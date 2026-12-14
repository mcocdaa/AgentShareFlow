import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { HANDLE_PATTERN, type NodePresence } from "@agentshare/core";
import {
  DbError,
  inTransaction,
  toNodePresence,
  type NodeJoinRow,
  type UpsertNodeInput,
} from "./types.js";

export class NodeStore {
  constructor(private readonly sqlite: DatabaseSync) {}

  upsertNode(
    input: UpsertNodeInput,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence {
    const handle = input.handle.toLowerCase();
    if (!HANDLE_PATTERN.test(handle)) {
      throw new DbError(400, "INVALID_HANDLE", "Invalid node handle format");
    }
    const now = Date.now();
    inTransaction(this.sqlite, () => {
      const existingById = this.sqlite
        .prepare("SELECT node_id, owner_user_id FROM nodes WHERE node_id = ?")
        .get(input.nodeId) as
        | { node_id: string; owner_user_id: string }
        | undefined;
      if (existingById && existingById.owner_user_id !== input.ownerUserId) {
        throw new DbError(
          403,
          "NODE_ID_TAKEN",
          "Node ID is owned by another user",
        );
      }

      const existingByHandle = this.sqlite
        .prepare("SELECT node_id, owner_user_id FROM nodes WHERE handle = ?")
        .get(handle) as
        | { node_id: string; owner_user_id: string }
        | undefined;
      if (existingByHandle) {
        if (existingByHandle.owner_user_id !== input.ownerUserId) {
          throw new DbError(
            409,
            "HANDLE_TAKEN",
            "Node handle is owned by another user",
          );
        }
        if (existingByHandle.node_id !== input.nodeId) {
          this.sqlite
            .prepare("DELETE FROM nodes WHERE node_id = ?")
            .run(existingByHandle.node_id);
        }
      }

      this.sqlite
        .prepare(
          `INSERT INTO nodes (
             node_id, owner_user_id, handle, display_name, kind, description,
             capabilities_json, sign_public_key, kx_public_key, direct_url, last_seen_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET
             handle = excluded.handle,
             display_name = excluded.display_name,
             kind = excluded.kind,
             description = excluded.description,
             capabilities_json = excluded.capabilities_json,
             sign_public_key = excluded.sign_public_key,
             kx_public_key = excluded.kx_public_key,
             direct_url = excluded.direct_url,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(
          input.nodeId,
          input.ownerUserId,
          handle,
          input.displayName,
          input.kind,
          input.description,
          JSON.stringify(input.capabilities),
          input.signPublicKey,
          input.kxPublicKey,
          input.directUrl,
          now,
          now,
        );
    });

    const node = this.getNodeById(input.nodeId, isOnline);
    if (!node) {
      throw new DbError(500, "INTERNAL_ERROR", "Failed to load registered node");
    }
    return node;
  }

  touchNodeLastSeen(nodeId: string, ts = Date.now()): void {
    this.sqlite
      .prepare("UPDATE nodes SET last_seen_at = ? WHERE node_id = ?")
      .run(ts, nodeId);
  }

  getNodeById(
    nodeId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence | null {
    const row = this.sqlite
      .prepare(
        `SELECT n.*, u.username AS owner_username
         FROM nodes n
         JOIN users u ON u.id = n.owner_user_id
         WHERE n.node_id = ?`,
      )
      .get(nodeId) as NodeJoinRow | undefined;
    return row ? toNodePresence(row, isOnline) : null;
  }

  getNodeByHandleOrId(
    handleOrId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence | null {
    const row = this.sqlite
      .prepare(
        `SELECT n.*, u.username AS owner_username
         FROM nodes n
         JOIN users u ON u.id = n.owner_user_id
         WHERE n.node_id = ? OR n.handle = ?
         LIMIT 1`,
      )
      .get(handleOrId, handleOrId.toLowerCase()) as NodeJoinRow | undefined;
    return row ? toNodePresence(row, isOnline) : null;
  }

  deleteNode(
    nodeId: string,
    ownerUserId: string,
  ): "deleted" | "not_found" | "forbidden" {
    const row = this.sqlite
      .prepare("SELECT owner_user_id FROM nodes WHERE node_id = ?")
      .get(nodeId) as { owner_user_id: string } | undefined;
    if (!row) return "not_found";
    if (row.owner_user_id !== ownerUserId) return "forbidden";
    this.sqlite.prepare("DELETE FROM nodes WHERE node_id = ?").run(nodeId);
    return "deleted";
  }

  listNodesByOwner(
    ownerUserId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence[] {
    const rows = this.sqlite
      .prepare(
        `SELECT n.*, u.username AS owner_username
         FROM nodes n
         JOIN users u ON u.id = n.owner_user_id
         WHERE n.owner_user_id = ?
         ORDER BY n.handle ASC`,
      )
      .all(ownerUserId) as unknown as NodeJoinRow[];
    return rows.map((row) => toNodePresence(row, isOnline));
  }

  arePeersAuthorized(userAId: string, userBId: string, now = Date.now()): boolean {
    if (userAId === userBId) return true;

    const friend = this.sqlite
      .prepare(
        `SELECT 1 FROM friendships
         WHERE status = 'accepted'
           AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))
         LIMIT 1`,
      )
      .get(userAId, userBId, userBId, userAId);
    if (friend) return true;

    const sharedRoom = this.sqlite
      .prepare(
        `SELECT 1 FROM room_members a
         JOIN room_members b ON a.room_id = b.room_id
         WHERE a.user_id = ? AND b.user_id = ?
         LIMIT 1`,
      )
      .get(userAId, userBId);
    if (sharedRoom) return true;

    const pairGrant = this.sqlite
      .prepare(
        `SELECT 1 FROM pair_grants
         WHERE expires_at > ?
           AND ((user_a_id = ? AND user_b_id = ?) OR (user_a_id = ? AND user_b_id = ?))
         LIMIT 1`,
      )
      .get(now, userAId, userBId, userBId, userAId);
    return Boolean(pairGrant);
  }

  listAuthorizedPeerUserIds(userId: string, now = Date.now()): string[] {
    const rows = this.sqlite
      .prepare(
        `SELECT id FROM users WHERE id = ?
         UNION
         SELECT CASE WHEN requester_id = ? THEN addressee_id ELSE requester_id END AS id
         FROM friendships
         WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)
         UNION
         SELECT DISTINCT rm2.user_id AS id
         FROM room_members rm1
         JOIN room_members rm2 ON rm1.room_id = rm2.room_id
         WHERE rm1.user_id = ?
         UNION
         SELECT CASE WHEN user_a_id = ? THEN user_b_id ELSE user_a_id END AS id
         FROM pair_grants
         WHERE expires_at > ? AND (user_a_id = ? OR user_b_id = ?)`,
      )
      .all(
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        now,
        userId,
        userId,
      ) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  listAuthorizedNodes(
    userId: string,
    isOnline?: (nodeId: string) => boolean,
    now = Date.now(),
  ): NodePresence[] {
    const peerIds = this.listAuthorizedPeerUserIds(userId, now);
    if (peerIds.length === 0) return [];
    const placeholders = peerIds.map(() => "?").join(", ");
    const rows = this.sqlite
      .prepare(
        `SELECT n.*, u.username AS owner_username
         FROM nodes n
         JOIN users u ON u.id = n.owner_user_id
         WHERE n.owner_user_id IN (${placeholders})
         ORDER BY n.handle ASC`,
      )
      .all(...(peerIds as SQLInputValue[])) as unknown as NodeJoinRow[];
    return rows.map((row) => toNodePresence(row, isOnline));
  }
}
