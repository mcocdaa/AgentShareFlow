import type { Server } from "node:http";
import path from "node:path";
import {
  createSignedEncryptedPacket,
  DirectHttpTransport,
  FallbackTransportRouter,
  RelayTransport,
  WebRtcTransportStub,
  type DmMessage,
  type DmPayload,
  type IceServerConfig,
  type InboxItem,
  type LocalNodeStatus,
  type NodePolicyConfig,
  type NodePresence,
  type PeerTransport,
  type ServerToClientFrame,
  type TransportAttempt,
  type TransportMode,
} from "@agentshare/core";
import { McpPassiveAdapter, type AgentAdapter } from "./adapters.js";
import {
  clearDaemonState,
  loadOrCreateIdentity,
  loadPolicy,
  normalizeServerUrl,
  resolveHomeDir,
  saveDaemonState,
  type DaemonState,
  type NodeIdentity,
} from "./config.js";
import {
  closeServer,
  DaemonHttpError,
  normalizeOrigin,
} from "./daemon/http-utils.js";
import { InboundMessageProcessor } from "./daemon/inbound-processor.js";
import { startLocalControlHttpServer } from "./daemon/local-control-server.js";
import { startP2pHttpServer } from "./daemon/p2p-server.js";
import {
  DaemonWsSession,
  type NodeRegisteredFrame,
} from "./daemon/ws-session.js";
import { LocalStore, type PendingApproval } from "./local-store.js";
import { PolicyGuard } from "./policy.js";
import { ServerApiClient } from "./server-client.js";
import { WebRtcPeerManager, WebRtcTransport } from "./webrtc.js";

export { DaemonHttpError };

export interface AgentNodeDaemonOptions {
  homeDir?: string;
  serverUrl: string;
  token: string;
  handle: string;
  displayName?: string;
  description?: string;
  capabilities?: string[];
  adapter?: AgentAdapter;
  policy?: NodePolicyConfig;
  policyPath?: string;
  bindHost?: string;
  port?: number;
  advertiseUrl?: string | null;
  localControlPort?: number;
  allowedOrigins?: string[];
  allowPrivate?: boolean;
  directTimeoutMs?: number;
  enableWebRtc?: boolean;
  iceServers?: IceServerConfig[];
  webrtcConnectTimeoutMs?: number;
  webrtcAckTimeoutMs?: number;
  wsHeartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onLog?: (message: string) => void;
}

export interface SendDmResult {
  message: DmMessage;
  transport: TransportMode;
  attempts: TransportAttempt[];
}

interface MentionWaiter {
  resolve: (items: InboxItem[]) => void;
  timer: NodeJS.Timeout;
}

export class AgentNodeDaemon {
  readonly homeDir: string;
  readonly serverUrl: string;
  readonly handle: string;
  readonly displayName: string;
  readonly description: string;
  readonly capabilities: string[];
  readonly adapter: AgentAdapter;
  readonly api: ServerApiClient;

  private readonly bindHost: string;
  private readonly port: number;
  private readonly advertiseUrlOption?: string | null;
  private readonly localControlPort: number;
  private readonly allowedOrigins: string[];
  private readonly allowPrivate: boolean;
  private readonly directTimeoutMs: number;
  private readonly enableWebRtc: boolean;
  private readonly iceServersOverride?: IceServerConfig[];
  private readonly webrtcConnectTimeoutMs?: number;
  private readonly webrtcAckTimeoutMs?: number;
  private readonly onLog: (message: string) => void;

  private identity!: NodeIdentity;
  private store!: LocalStore;
  private policyGuard: PolicyGuard;
  private router!: FallbackTransportRouter;
  private relayTransport!: RelayTransport;
  private webrtcManager: WebRtcPeerManager | null = null;
  private inbound!: InboundMessageProcessor;
  private readonly wsSession: DaemonWsSession;

  private p2pServer: Server | null = null;
  private localControlServer: Server | null = null;

  private _directUrl: string | null = null;
  private _localControlUrl = "";
  private _localControlToken = "";
  private _relayEnabled = false;
  private _ownerUsername: string | null = null;
  private closing = false;
  private started = false;

  private readonly peerCache = new Map<string, NodePresence>();
  private readonly roomSlugCache = new Map<string, string>();
  private readonly waiters = new Set<MentionWaiter>();
  private readonly backgroundTasks = new Set<Promise<void>>();

  constructor(options: AgentNodeDaemonOptions) {
    this.homeDir = resolveHomeDir(options.homeDir);
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.handle = options.handle.trim().replace(/^@/, "").toLowerCase();
    this.displayName = options.displayName?.trim() || this.handle;
    this.description = options.description ?? "";
    this.capabilities = options.capabilities ? [...options.capabilities] : [];
    this.adapter = options.adapter ?? new McpPassiveAdapter();
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.advertiseUrlOption = options.advertiseUrl;
    this.localControlPort = options.localControlPort ?? 0;
    this.allowedOrigins = (options.allowedOrigins ?? [])
      .map(normalizeOrigin)
      .filter((origin) => origin.length > 0);
    this.allowPrivate = options.allowPrivate ?? false;
    this.directTimeoutMs = options.directTimeoutMs ?? 5_000;
    this.enableWebRtc = options.enableWebRtc ?? true;
    this.iceServersOverride =
      options.iceServers !== undefined
        ? options.iceServers.map((s) => ({
            urls: Array.isArray(s.urls) ? [...s.urls] : s.urls,
            ...(s.username !== undefined ? { username: s.username } : {}),
            ...(s.credential !== undefined ? { credential: s.credential } : {}),
          }))
        : undefined;
    this.webrtcConnectTimeoutMs = options.webrtcConnectTimeoutMs;
    this.webrtcAckTimeoutMs = options.webrtcAckTimeoutMs;
    this.onLog = options.onLog ?? (() => {});
    this.api = new ServerApiClient({
      serverUrl: this.serverUrl,
      token: options.token,
    });

    const policy = options.policy ?? loadPolicy(this.homeDir, options.policyPath);
    this.policyGuard = new PolicyGuard(policy);

    this.wsSession = new DaemonWsSession({
      serverUrl: this.serverUrl,
      token: options.token,
      wsHeartbeatMs: options.wsHeartbeatMs ?? 25_000,
      reconnectBaseMs: options.reconnectBaseMs ?? 500,
      reconnectMaxMs: options.reconnectMaxMs ?? 15_000,
      buildRegisterFrame: () => ({
        type: "node.register",
        nodeId: this.identity.nodeId,
        handle: this.handle,
        displayName: this.displayName,
        kind: this.adapter.kind,
        description: this.description,
        capabilities: this.capabilities,
        signPublicKey: this.identity.keys.signPublicKey,
        kxPublicKey: this.identity.keys.kxPublicKey,
        directUrl: this._directUrl,
      }),
      onRegistered: (frame) => this.handleNodeRegistered(frame),
      onFrame: (frame) => this.handleServerFrame(frame),
      onLog: (msg) => this.onLog(msg),
    });
  }

  get nodeId(): string {
    return this.identity.nodeId;
  }

  get directUrl(): string | null {
    return this._directUrl;
  }

  get localControlUrl(): string {
    return this._localControlUrl;
  }

  get localControlToken(): string {
    return this._localControlToken;
  }

  get online(): boolean {
    return this.wsSession.online;
  }

  get relayEnabled(): boolean {
    return this._relayEnabled;
  }

  get webrtcEnabled(): boolean {
    return this.enableWebRtc;
  }

  get authStopped(): boolean {
    return this.wsSession.authStopped;
  }

  get reconnectCount(): number {
    return this.wsSession.reconnectCount;
  }

  get localStore(): LocalStore {
    return this.store;
  }

  getStatus(): LocalNodeStatus {
    return {
      nodeId: this.identity.nodeId,
      handle: this.handle,
      directUrl: this._directUrl,
      online: this.wsSession.online,
      relayEnabled: this._relayEnabled,
      webrtcEnabled: this.enableWebRtc,
      serverUrl: this.serverUrl,
    };
  }

  async start(): Promise<DaemonState> {
    if (this.started) {
      return this.buildDaemonState();
    }
    this.closing = false;
    this.wsSession.resetForStart();
    this.identity = loadOrCreateIdentity(this.homeDir);
    this.store = new LocalStore(path.join(this.homeDir, "local.db"));

    this.inbound = new InboundMessageProcessor({
      identity: this.identity,
      handle: this.handle,
      getOwnerUsername: () => this._ownerUsername,
      isClosing: () => this.closing,
      adapter: this.adapter,
      api: this.api,
      store: this.store,
      policyGuard: this.policyGuard,
      roomSlugCache: this.roomSlugCache,
      resolvePeer: (handleOrId, forceRefresh) =>
        this.resolvePeer(handleOrId, forceRefresh),
      sendDm: (target, content, opts) => this.sendDm(target, content, opts),
      notifyWaiters: () => this.notifyWaiters(),
      trackTask: (promise) => this.trackTask(promise),
      onLog: (msg) => this.onLog(msg),
    });

    this.relayTransport = new RelayTransport({
      enabled: () => this._relayEnabled,
      forward: (toNodeId, packet) =>
        this.wsSession.forwardViaRelay(
          toNodeId,
          packet,
          this.peerCache.get(toNodeId),
        ),
    });

    let webrtcTransport: PeerTransport;
    if (this.enableWebRtc) {
      this.webrtcManager = new WebRtcPeerManager({
        localNodeId: this.identity.nodeId,
        iceServers: this.iceServersOverride ?? [],
        connectTimeoutMs: this.webrtcConnectTimeoutMs,
        ackTimeoutMs: this.webrtcAckTimeoutMs,
        sendSignal: (signal) =>
          this.wsSession.sendWebRtcSignal(
            signal,
            this.peerCache.get(signal.toNodeId),
          ),
        onInboundPacket: async (packet) => {
          const outcome = await this.inbound.handleInboundPacket(
            packet,
            "webrtc",
          );
          return outcome.ok
            ? { ok: true, status: 200 }
            : { ok: false, status: outcome.status, error: outcome.error };
        },
        onLog: (msg) => this.onLog(msg),
      });
      webrtcTransport = new WebRtcTransport(this.webrtcManager);
    } else {
      this.webrtcManager = null;
      webrtcTransport = new WebRtcTransportStub(
        "WebRTC disabled by configuration",
      );
    }

    this.router = new FallbackTransportRouter({
      direct: new DirectHttpTransport({
        allowPrivate: this.allowPrivate,
        timeoutMs: this.directTimeoutMs,
      }),
      webrtc: webrtcTransport,
      relay: this.relayTransport,
    });

    try {
      const p2p = await startP2pHttpServer(
        {
          bindHost: this.bindHost,
          port: this.port,
          advertiseUrl: this.advertiseUrlOption,
        },
        {
          nodeId: this.identity.nodeId,
          handle: this.handle,
          onInboundPacket: (packet) =>
            this.inbound.handleInboundPacket(packet, "direct"),
        },
      );
      this.p2pServer = p2p.server;
      this._directUrl = p2p.directUrl;

      const localCtrl = await startLocalControlHttpServer(
        {
          port: this.localControlPort,
          allowedOrigins: this.allowedOrigins,
        },
        {
          getStatus: () => this.getStatus(),
          listInboxItems: (opts) => this.store.listInboxItems(opts),
          waitForMention: (timeoutSec) => this.waitForMention(timeoutSec),
          markInboxRead: (ids) => this.store.markInboxRead(ids),
          listDmMessages: (opts) => this.store.listDmMessages(opts),
          sendDm: (peer, content, opts) => this.sendDm(peer, content, opts),
          listPendingApprovals: (status) =>
            this.store.listPendingApprovals(status),
          approvePending: (id) => this.approvePending(id),
          rejectPending: (id) => this.rejectPending(id),
        },
      );
      this.localControlServer = localCtrl.server;
      this._localControlUrl = localCtrl.localControlUrl;
      this._localControlToken = localCtrl.localControlToken;

      await this.wsSession.connectInitial();
    } catch (err) {
      await this.close();
      throw err;
    }

    this.started = true;
    const state = this.buildDaemonState();
    saveDaemonState(this.homeDir, state);
    return state;
  }

  private buildDaemonState(): DaemonState {
    return {
      localControlUrl: this._localControlUrl,
      localControlToken: this._localControlToken,
      handle: this.handle,
      nodeId: this.identity.nodeId,
      directUrl: this._directUrl,
      serverUrl: this.serverUrl,
      pid: process.pid,
      startedAt: Date.now(),
    };
  }

  async subscribeRoom(roomId: string): Promise<void> {
    if (this.wsSession.isOpen) {
      this.wsSession.sendFrame({ type: "room.subscribe", roomId });
    }
  }

  private handleNodeRegistered(frame: NodeRegisteredFrame): void {
    this._relayEnabled = frame.relayEnabled;
    this.relayTransport.setEnabled(frame.relayEnabled);
    this._ownerUsername = frame.node.ownerUsername;
    if (
      this.iceServersOverride === undefined &&
      Array.isArray(frame.iceServers)
    ) {
      this.webrtcManager?.updateIceServers(frame.iceServers);
    }
    this.peerCache.set(frame.node.nodeId, frame.node);
    this.peerCache.set(frame.node.handle.toLowerCase(), frame.node);
    this.trackTask(this.syncRoomSubscriptions());
  }

  private async syncRoomSubscriptions(): Promise<void> {
    try {
      const { rooms } = await this.api.listRooms();
      for (const room of rooms) {
        this.roomSlugCache.set(room.id, room.slug);
        if (this.wsSession.isOpen) {
          this.wsSession.sendFrame({ type: "room.subscribe", roomId: room.id });
        }
      }
    } catch {
      // Room subscription sync is best-effort on connect.
    }
  }

  private handleServerFrame(frame: ServerToClientFrame): void {
    switch (frame.type) {
      case "pong":
        return;
      case "presence.update": {
        this.peerCache.set(frame.node.nodeId, frame.node);
        this.peerCache.set(frame.node.handle.toLowerCase(), frame.node);
        return;
      }
      case "settings.update": {
        this._relayEnabled = frame.relayEnabled;
        this.relayTransport.setEnabled(frame.relayEnabled);
        return;
      }
      case "relay.deliver": {
        this.trackTask(
          this.inbound
            .handleInboundPacket(frame.packet, "relay")
            .then(() => undefined),
        );
        return;
      }
      case "inbox.mention": {
        this.trackTask(
          this.inbound.handleInboxMention(frame.item, frame.message),
        );
        return;
      }
      case "signal.deliver": {
        if (
          this.webrtcManager &&
          (frame.signalType === "webrtc_sdp" ||
            frame.signalType === "webrtc_ice")
        ) {
          this.trackTask(
            this.webrtcManager.handleSignal(
              frame.fromNodeId,
              frame.signalType,
              frame.payload,
            ),
          );
        }
        return;
      }
      case "room.message":
      case "room.loop_broken":
        return;
      case "error": {
        this.onLog(`Server WS error [${frame.code}]: ${frame.message}`);
        return;
      }
    }
  }

  private async resolvePeer(
    handleOrId: string,
    forceRefresh = false,
  ): Promise<NodePresence> {
    const key = handleOrId.trim().replace(/^@/, "");
    const lowerKey = key.toLowerCase();
    if (!forceRefresh) {
      const cached = this.peerCache.get(key) ?? this.peerCache.get(lowerKey);
      if (cached) return cached;
    }
    const { node } = await this.api.getNode(key);
    this.peerCache.set(node.nodeId, node);
    this.peerCache.set(node.handle.toLowerCase(), node);
    return node;
  }

  private async refreshRelayState(): Promise<void> {
    try {
      const info = await this.api.serverInfo();
      this._relayEnabled = info.relayEnabled;
      this.relayTransport.setEnabled(info.relayEnabled);
      if (
        this.iceServersOverride === undefined &&
        Array.isArray(info.iceServers)
      ) {
        this.webrtcManager?.updateIceServers(info.iceServers);
      }
    } catch {
      // Keep last known relay state from WS if info fetch fails transiently.
    }
  }

  async sendDm(
    targetHandleOrId: string,
    content: string,
    opts?: {
      forceRelay?: boolean;
      payloadKind?: DmPayload["kind"];
      taskId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<SendDmResult> {
    const peer = await this.resolvePeer(targetHandleOrId, true);
    await this.refreshRelayState();

    const packet = createSignedEncryptedPacket({
      fromNodeId: this.identity.nodeId,
      fromHandle: this.handle,
      toNodeId: peer.nodeId,
      senderSignPrivateKey: this.identity.keys.signPrivateKey,
      senderKxPrivateKey: this.identity.keys.kxPrivateKey,
      recipientKxPublicKey: peer.kxPublicKey,
      payload: {
        kind: opts?.payloadKind ?? "text",
        text: content,
        ...(opts?.taskId ? { taskId: opts.taskId } : {}),
        ...(opts?.metadata ? { metadata: opts.metadata } : {}),
      },
    });

    const result = await this.router.send(
      {
        nodeId: peer.nodeId,
        handle: peer.handle,
        directUrl: peer.directUrl,
      },
      packet,
      { forceRelay: opts?.forceRelay },
    );

    const message: DmMessage = {
      id: packet.id,
      peerNodeId: peer.nodeId,
      peerHandle: peer.handle,
      direction: "out",
      content,
      transport: result.mode,
      encrypted: true,
      status: "delivered",
      createdAt: packet.timestamp,
    };
    this.store.insertDmMessage(message);

    return {
      message,
      transport: result.mode,
      attempts: result.attempts,
    };
  }

  waitForMention(timeoutSec = 30): Promise<InboxItem[]> {
    const existing = this.store.listInboxItems({ unreadOnly: true });
    if (existing.length > 0) {
      return Promise.resolve(existing);
    }
    const timeoutMs = Math.max(0, timeoutSec) * 1000;
    if (timeoutMs === 0) {
      return Promise.resolve([]);
    }
    return new Promise((resolve) => {
      const waiter: MentionWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve([]);
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  private notifyWaiters(): void {
    if (this.waiters.size === 0) return;
    const unread = this.store.listInboxItems({ unreadOnly: true });
    if (unread.length === 0) return;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(unread);
    }
    this.waiters.clear();
  }

  approvePending(id: string): Promise<{ ok: true; reply: string | null }> {
    return this.inbound.approvePending(id);
  }

  rejectPending(id: string): Promise<{ ok: true }> {
    return this.inbound.rejectPending(id);
  }

  listPendingApprovals(status?: PendingApproval["status"]): PendingApproval[] {
    return this.store.listPendingApprovals(status);
  }

  private trackTask(promise: Promise<void>): void {
    const wrapped = promise.catch((err) => {
      this.onLog(
        `Daemon task error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    this.backgroundTasks.add(wrapped);
    void wrapped.finally(() => {
      this.backgroundTasks.delete(wrapped);
    });
  }

  async close(): Promise<void> {
    this.closing = true;

    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    this.waiters.clear();

    if (this.webrtcManager) {
      const manager = this.webrtcManager;
      this.webrtcManager = null;
      await manager.close();
    }

    this.wsSession.close();

    await Promise.allSettled([...this.backgroundTasks]);
    await closeServer(this.p2pServer);
    this.p2pServer = null;
    await closeServer(this.localControlServer);
    this.localControlServer = null;

    if (this.store) {
      try {
        this.store.close();
      } catch {
        // Ignore already-closed database.
      }
    }
    if (this.started) {
      clearDaemonState(this.homeDir);
      this.started = false;
    }
  }
}
