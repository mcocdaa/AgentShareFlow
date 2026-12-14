import { randomUUID } from "node:crypto";
import {
  verifyAndDecryptPacket,
  type DmMessage,
  type DmPayload,
  type InboxItem,
  type NodePresence,
  type P2pPacket,
  type RoomMessage,
  type TransportMode,
} from "@agentshare/core";
import type { AgentAdapter } from "../adapters.js";
import type { NodeIdentity } from "../config.js";
import type { LocalStore } from "../local-store.js";
import type { PolicyGuard } from "../policy.js";
import type { ServerApiClient } from "../server-client.js";
import { DaemonHttpError } from "./http-utils.js";
import type { InboundPacketOutcome } from "./p2p-server.js";

const MAX_SEEN_NONCES = 50_000;

export interface InboundProcessorDeps {
  identity: NodeIdentity;
  handle: string;
  getOwnerUsername: () => string | null;
  isClosing: () => boolean;
  adapter: AgentAdapter;
  api: ServerApiClient;
  store: LocalStore;
  policyGuard: PolicyGuard;
  roomSlugCache: Map<string, string>;
  resolvePeer: (handleOrId: string, forceRefresh?: boolean) => Promise<NodePresence>;
  sendDm: (
    targetHandleOrId: string,
    content: string,
    opts?: { payloadKind?: DmPayload["kind"] },
  ) => Promise<unknown>;
  notifyWaiters: () => void;
  trackTask: (promise: Promise<void>) => void;
  onLog: (message: string) => void;
}

export class InboundMessageProcessor {
  // Replay nonce cache is kept in memory (bounded to MAX_SEEN_NONCES);
  // it resets on daemon restart within the +-5 min packet clock-skew window.
  private readonly seenNonces = new Set<string>();

  constructor(private readonly deps: InboundProcessorDeps) {}

  private pruneSeenNonces(): void {
    if (this.seenNonces.size <= MAX_SEEN_NONCES) return;
    let removed = 0;
    for (const key of this.seenNonces) {
      this.seenNonces.delete(key);
      removed += 1;
      if (removed >= 10_000) break;
    }
  }

  async handleInboundPacket(
    packet: P2pPacket,
    transport: TransportMode,
  ): Promise<InboundPacketOutcome> {
    if (packet.toNodeId !== this.deps.identity.nodeId) {
      return { ok: false, status: 403, error: "Packet recipient nodeId mismatch" };
    }

    let sender: NodePresence;
    try {
      sender = await this.deps.resolvePeer(packet.fromNodeId);
    } catch (err) {
      return {
        ok: false,
        status: 403,
        error: `Unknown or unauthorized sender node: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let payload: DmPayload;
    try {
      payload = verifyAndDecryptPacket({
        packet,
        expectedToNodeId: this.deps.identity.nodeId,
        senderSignPublicKey: sender.signPublicKey,
        senderKxPublicKey: sender.kxPublicKey,
        recipientKxPrivateKey: this.deps.identity.keys.kxPrivateKey,
        seenNonces: this.seenNonces,
      });
    } catch (firstErr) {
      const firstMsg =
        firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (firstMsg.includes("Replay detected") || firstMsg.includes("clock skew")) {
        return { ok: false, status: 400, error: firstMsg };
      }
      try {
        sender = await this.deps.resolvePeer(packet.fromNodeId, true);
        payload = verifyAndDecryptPacket({
          packet,
          expectedToNodeId: this.deps.identity.nodeId,
          senderSignPublicKey: sender.signPublicKey,
          senderKxPublicKey: sender.kxPublicKey,
          recipientKxPrivateKey: this.deps.identity.keys.kxPrivateKey,
          seenNonces: this.seenNonces,
        });
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error:
            err instanceof Error ? err.message : "Packet verification failed",
        };
      }
    }
    this.pruneSeenNonces();

    const evalResult = this.deps.policyGuard.evaluate({
      fromHandle: sender.handle || packet.fromHandle,
      fromUsername: sender.ownerUsername,
    });

    if (evalResult.decision === "deny_policy") {
      return {
        ok: false,
        status: 403,
        error: evalResult.reason ?? "Denied by local policy",
        decision: evalResult.decision,
      };
    }

    if (evalResult.decision === "deny_rate_limit") {
      return {
        ok: false,
        status: 429,
        error: evalResult.reason ?? "Rate limit exceeded",
        decision: evalResult.decision,
      };
    }

    if (evalResult.decision === "require_approval") {
      const dm: DmMessage = {
        id: packet.id,
        peerNodeId: sender.nodeId,
        peerHandle: sender.handle,
        direction: "in",
        content: payload.text,
        transport,
        encrypted: true,
        status: "pending_approval",
        createdAt: packet.timestamp,
      };
      this.deps.store.insertDmMessage(dm);
      this.deps.store.insertPendingApproval({
        id: randomUUID(),
        kind: "dm",
        fromHandle: sender.handle,
        fromNodeId: sender.nodeId,
        roomId: null,
        messageId: packet.id,
        content: payload.text,
        hopChainId: null,
        status: "pending",
        createdAt: Date.now(),
      });
      this.deps.store.insertInboxItem({
        id: randomUUID(),
        kind: "approval_request",
        fromHandle: sender.handle,
        fromNodeId: sender.nodeId,
        roomId: null,
        roomName: null,
        messageId: packet.id,
        preview: payload.text.slice(0, 140),
        transport,
        createdAt: Date.now(),
        read: false,
      });
      this.deps.notifyWaiters();
      return { ok: true, dmStatus: "pending_approval" };
    }

    const dm: DmMessage = {
      id: packet.id,
      peerNodeId: sender.nodeId,
      peerHandle: sender.handle,
      direction: "in",
      content: payload.text,
      transport,
      encrypted: true,
      status: "delivered",
      createdAt: packet.timestamp,
    };
    this.deps.store.insertDmMessage(dm);
    this.deps.store.insertInboxItem({
      id: randomUUID(),
      kind: "dm",
      fromHandle: sender.handle,
      fromNodeId: sender.nodeId,
      roomId: null,
      roomName: null,
      messageId: packet.id,
      preview: payload.text.slice(0, 140),
      transport,
      createdAt: Date.now(),
      read: false,
    });
    this.deps.notifyWaiters();

    // Auto-replies are sent with kind "task_result" so two active bots never loop on DMs.
    if (payload.kind !== "task_result") {
      const readOnlyDir =
        evalResult.decision === "allow_read_only"
          ? evalResult.allowedDir
          : undefined;
      this.deps.trackTask(this.runAdapterForDm(sender, payload.text, readOnlyDir));
    }

    return { ok: true, dmStatus: "delivered" };
  }

  private async runAdapterForDm(
    sender: NodePresence,
    text: string,
    readOnlyDir?: string,
  ): Promise<void> {
    if (this.deps.isClosing()) return;
    try {
      const reply = await this.deps.adapter.handleTurn({
        text,
        fromHandle: sender.handle,
        roomId: null,
        ...(readOnlyDir ? { readOnlyDir } : {}),
      });
      if (reply && !this.deps.isClosing()) {
        await this.deps.sendDm(sender.nodeId, reply, {
          payloadKind: "task_result",
        });
      }
    } catch (err) {
      this.deps.onLog(
        `Adapter DM handling error for @${sender.handle}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async handleInboxMention(
    item: InboxItem,
    message: RoomMessage,
  ): Promise<void> {
    if (this.deps.isClosing()) return;
    if (message.senderNodeId === this.deps.identity.nodeId) return;
    if (message.loopBroken) return;

    const myHandle = this.deps.handle.toLowerCase();
    const myOwner = this.deps.getOwnerUsername()?.toLowerCase();
    const mentions = message.mentions.map((m) => m.toLowerCase());
    if (mentions.length > 0) {
      const targeted =
        this.deps.adapter.kind === "mcp"
          ? mentions.includes(myHandle) ||
            Boolean(myOwner && mentions.includes(myOwner))
          : mentions.includes(myHandle);
      if (!targeted) {
        return;
      }
    }

    const roomSlug =
      this.deps.roomSlugCache.get(message.roomId) ?? item.roomName ?? undefined;
    const evalResult = this.deps.policyGuard.evaluate({
      fromHandle: message.senderHandle,
      fromUsername:
        message.senderType === "human" ? message.senderHandle : undefined,
      roomSlug,
      roomId: message.roomId,
    });

    if (
      evalResult.decision === "deny_policy" ||
      evalResult.decision === "deny_rate_limit"
    ) {
      return;
    }

    if (evalResult.decision === "require_approval") {
      this.deps.store.insertPendingApproval({
        id: randomUUID(),
        kind: "room_mention",
        fromHandle: message.senderHandle,
        fromNodeId: message.senderNodeId,
        roomId: message.roomId,
        messageId: message.id,
        content: message.content,
        hopChainId: message.hopChainId,
        status: "pending",
        createdAt: Date.now(),
      });
      this.deps.store.insertInboxItem({
        id: randomUUID(),
        kind: "approval_request",
        fromHandle: message.senderHandle,
        fromNodeId: message.senderNodeId,
        roomId: message.roomId,
        roomName: item.roomName,
        messageId: message.id,
        preview: message.content.slice(0, 140),
        createdAt: Date.now(),
        read: false,
      });
      this.deps.notifyWaiters();
      return;
    }

    this.deps.store.insertInboxItem({
      id: item.id || randomUUID(),
      kind: "room_mention",
      fromHandle: message.senderHandle,
      fromNodeId: message.senderNodeId,
      roomId: message.roomId,
      roomName: item.roomName,
      messageId: message.id,
      preview: item.preview || message.content.slice(0, 140),
      createdAt: item.createdAt || message.createdAt,
      read: false,
    });
    this.deps.notifyWaiters();

    if (this.deps.adapter.kind === "mcp") {
      return;
    }

    try {
      const context = await this.fetchRoomContext(message.roomId, message.id);
      const readOnlyDir =
        evalResult.decision === "allow_read_only"
          ? evalResult.allowedDir
          : undefined;
      const reply = await this.deps.adapter.handleTurn({
        text: message.content,
        fromHandle: message.senderHandle,
        roomId: message.roomId,
        context,
        ...(readOnlyDir ? { readOnlyDir } : {}),
      });
      if (reply && !this.deps.isClosing()) {
        await this.deps.api.sendRoomMessage(message.roomId, {
          content: reply,
          senderNodeId: this.deps.identity.nodeId,
          ...(message.hopChainId ? { hopChainId: message.hopChainId } : {}),
        });
      }
    } catch (err) {
      this.deps.onLog(
        `Adapter room mention error in ${message.roomId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async fetchRoomContext(
    roomId: string,
    excludeMessageId?: string,
  ): Promise<Array<{ sender: string; content: string }>> {
    try {
      const { messages } = await this.deps.api.listRoomMessages(roomId, {
        limit: 20,
      });
      return messages
        .filter((m) => m.id !== excludeMessageId)
        .map((m) => ({ sender: m.senderHandle, content: m.content }));
    } catch {
      return [];
    }
  }

  async approvePending(id: string): Promise<{ ok: true; reply: string | null }> {
    const approval = this.deps.store.getPendingApproval(id);
    if (!approval) {
      throw new DaemonHttpError(404, `Approval request not found: ${id}`);
    }
    if (approval.status !== "pending") {
      throw new DaemonHttpError(
        409,
        `Approval request ${id} is already ${approval.status}`,
      );
    }

    const updated = this.deps.store.updatePendingApprovalStatus(id, "approved");
    if (!updated) {
      throw new DaemonHttpError(409, `Approval request ${id} is no longer pending`);
    }
    this.deps.store.markInboxReadByMessageId(approval.messageId);

    let reply: string | null = null;
    if (approval.kind === "dm") {
      this.deps.store.updateDmStatus(approval.messageId, "delivered");
      reply = await this.deps.adapter.handleTurn({
        text: approval.content,
        fromHandle: approval.fromHandle,
        roomId: null,
      });
      if (reply && approval.fromNodeId) {
        await this.deps.sendDm(approval.fromNodeId, reply, {
          payloadKind: "task_result",
        });
      }
      return { ok: true, reply };
    }

    if (approval.roomId) {
      const context = await this.fetchRoomContext(
        approval.roomId,
        approval.messageId,
      );
      reply = await this.deps.adapter.handleTurn({
        text: approval.content,
        fromHandle: approval.fromHandle,
        roomId: approval.roomId,
        context,
      });
      if (reply) {
        await this.deps.api.sendRoomMessage(approval.roomId, {
          content: reply,
          senderNodeId: this.deps.identity.nodeId,
          ...(approval.hopChainId ? { hopChainId: approval.hopChainId } : {}),
        });
      }
    }

    return { ok: true, reply };
  }

  async rejectPending(id: string): Promise<{ ok: true }> {
    const approval = this.deps.store.getPendingApproval(id);
    if (!approval) {
      throw new DaemonHttpError(404, `Approval request not found: ${id}`);
    }
    if (approval.status !== "pending") {
      throw new DaemonHttpError(
        409,
        `Approval request ${id} is already ${approval.status}`,
      );
    }
    const updated = this.deps.store.updatePendingApprovalStatus(id, "rejected");
    if (!updated) {
      throw new DaemonHttpError(409, `Approval request ${id} is no longer pending`);
    }
    this.deps.store.markInboxReadByMessageId(approval.messageId);
    if (approval.kind === "dm") {
      this.deps.store.updateDmStatus(approval.messageId, "rejected");
    }
    return { ok: true };
  }
}
