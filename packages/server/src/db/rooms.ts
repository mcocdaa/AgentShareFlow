import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_AGENT_HOPS,
  type InboxItem,
  type RoomMessage,
  type RoomSummary,
} from "@agentshare/core";
import type { AuthStore } from "./auth.js";
import type { NodeStore } from "./nodes.js";
import {
  DbError,
  inTransaction,
  parseJsonStringArray,
  slugifyRoomName,
  toRoomMessage,
  type InsertRoomMessageInput,
  type RoomMemberInfo,
  type RoomMessageRow,
  type RoomRow,
} from "./types.js";

export class RoomStore {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly auth: AuthStore,
    private readonly nodes: NodeStore,
  ) {}

  findRoomByIdOrSlug(idOrSlug: string): RoomRow | null {
    const row = this.sqlite
      .prepare("SELECT * FROM rooms WHERE id = ? OR slug = ? LIMIT 1")
      .get(idOrSlug, idOrSlug.toLowerCase()) as RoomRow | undefined;
    return row ?? null;
  }

  createRoom(input: {
    name: string;
    slug?: string;
    topic?: string;
    createdBy: string;
    maxAgentHops?: number;
  }): RoomSummary {
    const now = Date.now();
    const id = randomUUID();
    const explicitSlug = input.slug?.trim().toLowerCase();
    if (
      explicitSlug !== undefined &&
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(explicitSlug)
    ) {
      throw new DbError(400, "INVALID_SLUG", "Invalid room slug format");
    }
    const maxAgentHops = input.maxAgentHops ?? DEFAULT_MAX_AGENT_HOPS;
    const topic = input.topic ?? "";

    return inTransaction(this.sqlite, () => {
      let slug = explicitSlug ?? slugifyRoomName(input.name);
      if (!explicitSlug) {
        let candidate = slug;
        let suffix = 1;
        while (
          this.sqlite
            .prepare("SELECT 1 FROM rooms WHERE slug = ?")
            .get(candidate)
        ) {
          candidate = `${slug}-${suffix++}`;
        }
        slug = candidate;
      } else {
        const exists = this.sqlite
          .prepare("SELECT 1 FROM rooms WHERE slug = ?")
          .get(slug);
        if (exists) {
          throw new DbError(409, "SLUG_TAKEN", "Room slug already exists");
        }
      }

      this.sqlite
        .prepare(
          "INSERT INTO rooms (id, slug, name, topic, created_by, max_agent_hops, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, slug, input.name, topic, input.createdBy, maxAgentHops, now);

      this.sqlite
        .prepare(
          "INSERT INTO room_members (room_id, user_id, role, last_read_seq, joined_at) VALUES (?, ?, 'owner', 0, ?)",
        )
        .run(id, input.createdBy, now);

      return {
        id,
        slug,
        name: input.name,
        topic,
        createdBy: input.createdBy,
        maxAgentHops,
        createdAt: now,
        unreadCount: 0,
        mentionCount: 0,
      };
    });
  }

  isRoomMember(roomId: string, userId: string): boolean {
    const row = this.sqlite
      .prepare(
        "SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ? LIMIT 1",
      )
      .get(roomId, userId);
    return Boolean(row);
  }

  addRoomMember(roomId: string, userId: string, role = "member"): void {
    this.sqlite
      .prepare(
        "INSERT OR IGNORE INTO room_members (room_id, user_id, role, last_read_seq, joined_at) VALUES (?, ?, ?, 0, ?)",
      )
      .run(roomId, userId, role, Date.now());
  }

  listRoomMemberUserIds(roomId: string): string[] {
    const rows = this.sqlite
      .prepare("SELECT user_id FROM room_members WHERE room_id = ?")
      .all(roomId) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  listRoomMembers(
    roomId: string,
    isOnline?: (nodeId: string) => boolean,
  ): RoomMemberInfo[] {
    const rows = this.sqlite
      .prepare(
        `SELECT rm.user_id, rm.role, rm.joined_at, u.username, u.display_name
         FROM room_members rm
         JOIN users u ON u.id = rm.user_id
         WHERE rm.room_id = ?
         ORDER BY rm.joined_at ASC`,
      )
      .all(roomId) as Array<{
      user_id: string;
      role: string;
      joined_at: number;
      username: string;
      display_name: string;
    }>;

    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      joinedAt: row.joined_at,
      nodes: this.nodes.listNodesByOwner(row.user_id, isOnline),
    }));
  }

  private getTargetHandlesForUser(userId: string): Set<string> {
    const handles = new Set<string>();
    const user = this.auth.getUserById(userId);
    if (user) {
      handles.add(user.username.toLowerCase());
    }
    const nodeRows = this.sqlite
      .prepare("SELECT handle FROM nodes WHERE owner_user_id = ?")
      .all(userId) as Array<{ handle: string }>;
    for (const row of nodeRows) {
      handles.add(row.handle.toLowerCase());
    }
    return handles;
  }

  getRoomSummaryForUser(roomId: string, userId: string): RoomSummary | null {
    const row = this.sqlite
      .prepare(
        `SELECT r.*, rm.last_read_seq
         FROM rooms r
         JOIN room_members rm ON rm.room_id = r.id
         WHERE r.id = ? AND rm.user_id = ?`,
      )
      .get(roomId, userId) as (RoomRow & { last_read_seq: number }) | undefined;
    if (!row) return null;

    const unreadRows = this.sqlite
      .prepare(
        `SELECT sender_type, sender_user_id, sender_handle, mentions_json, loop_broken
         FROM room_messages
         WHERE room_id = ? AND seq > ?`,
      )
      .all(roomId, row.last_read_seq) as Array<{
      sender_type: string;
      sender_user_id: string;
      sender_handle: string;
      mentions_json: string;
      loop_broken: number;
    }>;

    const targetHandles = this.getTargetHandlesForUser(userId);
    let unreadCount = 0;
    let mentionCount = 0;
    for (const msg of unreadRows) {
      if (msg.sender_type === "human" && msg.sender_user_id === userId) {
        continue;
      }
      unreadCount += 1;
      if (msg.loop_broken !== 0) continue;
      const mentions = parseJsonStringArray(msg.mentions_json);
      const senderLower = msg.sender_handle.toLowerCase();
      if (mentions.some((m) => m !== senderLower && targetHandles.has(m))) {
        mentionCount += 1;
      }
    }

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      topic: row.topic,
      createdBy: row.created_by,
      maxAgentHops: row.max_agent_hops,
      createdAt: row.created_at,
      unreadCount,
      mentionCount,
    };
  }

  listRoomsForUser(userId: string): RoomSummary[] {
    const rows = this.sqlite
      .prepare(
        `SELECT r.id
         FROM rooms r
         JOIN room_members rm ON rm.room_id = r.id
         WHERE rm.user_id = ?
         ORDER BY r.created_at ASC`,
      )
      .all(userId) as Array<{ id: string }>;

    const result: RoomSummary[] = [];
    for (const row of rows) {
      const summary = this.getRoomSummaryForUser(row.id, userId);
      if (summary) result.push(summary);
    }
    return result;
  }

  insertRoomMessage(input: InsertRoomMessageInput): RoomMessage {
    const now = Date.now();
    const id = randomUUID();
    return inTransaction(this.sqlite, () => {
      let hopCount = 0;
      let hopChainId: string | null = null;
      let loopBroken = false;

      if (input.senderType === "human") {
        hopCount = 0;
        hopChainId = randomUUID();
        loopBroken = false;
      } else if (input.mentions.length > 0) {
        const requested = input.requestedHopChainId?.trim();
        if (requested) {
          hopChainId = requested;
          const prevRow = this.sqlite
            .prepare(
              "SELECT COALESCE(MAX(hop_count), 0) AS max_hop FROM room_messages WHERE room_id = ? AND hop_chain_id = ?",
            )
            .get(input.roomId, hopChainId) as { max_hop: number };
          hopCount = Number(prevRow.max_hop) + 1;
        } else {
          hopChainId = randomUUID();
          hopCount = 1;
        }
        loopBroken = hopCount > input.maxAgentHops;
      } else if (input.requestedHopChainId?.trim()) {
        hopChainId = input.requestedHopChainId.trim();
        const prevRow = this.sqlite
          .prepare(
            "SELECT COALESCE(MAX(hop_count), 0) AS max_hop FROM room_messages WHERE room_id = ? AND hop_chain_id = ?",
          )
          .get(input.roomId, hopChainId) as { max_hop: number };
        hopCount = Number(prevRow.max_hop);
      }

      const seqRow = this.sqlite
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE room_id = ?",
        )
        .get(input.roomId) as { max_seq: number };
      const nextSeq = Number(seqRow.max_seq) + 1;

      this.sqlite
        .prepare(
          `INSERT INTO room_messages (
             id, room_id, seq, sender_type, sender_user_id, sender_node_id,
             sender_handle, content, mentions_json, hop_count, hop_chain_id, loop_broken, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.roomId,
          nextSeq,
          input.senderType,
          input.senderUserId,
          input.senderNodeId,
          input.senderHandle,
          input.content,
          JSON.stringify(input.mentions),
          hopCount,
          hopChainId,
          loopBroken ? 1 : 0,
          now,
        );

      return {
        id,
        roomId: input.roomId,
        seq: nextSeq,
        senderType: input.senderType,
        senderUserId: input.senderUserId,
        senderNodeId: input.senderNodeId,
        senderHandle: input.senderHandle,
        content: input.content,
        mentions: input.mentions,
        hopCount,
        hopChainId,
        loopBroken,
        createdAt: now,
      };
    });
  }

  listRoomMessages(roomId: string, sinceSeq = 0, limit = 50): RoomMessage[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeSince = Math.max(0, Math.floor(sinceSeq));
    const rows = this.sqlite
      .prepare(
        "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(roomId, safeSince, safeLimit) as unknown as RoomMessageRow[];
    return rows.map(toRoomMessage);
  }

  markRoomRead(roomId: string, userId: string, seq: number): void {
    const safeSeq = Math.max(0, Math.floor(seq));
    this.sqlite
      .prepare(
        "UPDATE room_members SET last_read_seq = MAX(last_read_seq, ?) WHERE room_id = ? AND user_id = ?",
      )
      .run(safeSeq, roomId, userId);
  }

  getInboxForUser(
    userId: string,
    opts?: { handle?: string; unreadOnly?: boolean; limit?: number },
  ): InboxItem[] {
    const ownedHandles = this.getTargetHandlesForUser(userId);
    let targetHandles: Set<string>;
    if (opts?.handle) {
      const normalized = opts.handle.toLowerCase();
      if (!ownedHandles.has(normalized)) {
        return [];
      }
      targetHandles = new Set([normalized]);
    } else {
      targetHandles = ownedHandles;
    }

    const unreadClause = opts?.unreadOnly ? "AND m.seq > rm.last_read_seq" : "";
    const rows = this.sqlite
      .prepare(
        `SELECT m.*, r.name AS room_name, rm.last_read_seq
         FROM room_messages m
         JOIN rooms r ON r.id = m.room_id
         JOIN room_members rm ON rm.room_id = m.room_id AND rm.user_id = ?
         WHERE m.loop_broken = 0 AND m.mentions_json != '[]' ${unreadClause}
         ORDER BY m.created_at DESC, m.seq DESC
         LIMIT 500`,
      )
      .all(userId) as unknown as Array<
      RoomMessageRow & { room_name: string; last_read_seq: number }
    >;

    const limit = Math.max(1, Math.min(200, opts?.limit ?? 100));
    const userRow = this.auth.getUserById(userId);
    const queryingSpecificNodeHandle =
      opts?.handle !== undefined &&
      userRow !== null &&
      opts.handle.toLowerCase() !== userRow.username.toLowerCase();
    const items: InboxItem[] = [];
    for (const row of rows) {
      if (
        !queryingSpecificNodeHandle &&
        row.sender_type === "human" &&
        row.sender_user_id === userId
      ) {
        continue;
      }
      const mentions = parseJsonStringArray(row.mentions_json);
      const senderLower = row.sender_handle.toLowerCase();
      const matched = mentions.some(
        (m) => m !== senderLower && targetHandles.has(m),
      );
      if (!matched) continue;
      items.push({
        id: `mention:${row.id}`,
        kind: "room_mention",
        fromHandle: row.sender_handle,
        fromNodeId: row.sender_node_id,
        roomId: row.room_id,
        roomName: row.room_name,
        messageId: row.id,
        preview: row.content.slice(0, 200),
        createdAt: row.created_at,
        read: row.seq <= row.last_read_seq,
      });
      if (items.length >= limit) break;
    }
    return items;
  }
}
