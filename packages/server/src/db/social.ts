import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  FriendRecord,
  NodePresence,
  PairCodeRecord,
} from "@agentshare/core";
import type { AuthStore } from "./auth.js";
import type { NodeStore } from "./nodes.js";
import { DbError, inTransaction, type PairCodeRow } from "./types.js";

export class SocialStore {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly auth: AuthStore,
    private readonly nodes: NodeStore,
  ) {}

  listFriends(userId: string): FriendRecord[] {
    const rows = this.sqlite
      .prepare(
        `SELECT
           f.id,
           f.requester_id,
           f.addressee_id,
           f.status,
           f.created_at,
           u.id AS friend_user_id,
           u.username AS friend_username,
           u.display_name AS friend_display_name
         FROM friendships f
         JOIN users u ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
         WHERE f.requester_id = ? OR f.addressee_id = ?
         ORDER BY f.created_at DESC`,
      )
      .all(userId, userId, userId) as Array<{
      id: string;
      requester_id: string;
      addressee_id: string;
      status: "pending" | "accepted";
      created_at: number;
      friend_user_id: string;
      friend_username: string;
      friend_display_name: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      userId,
      friendUserId: row.friend_user_id,
      friendUsername: row.friend_username,
      friendDisplayName: row.friend_display_name,
      status: row.status,
      direction: row.requester_id === userId ? "outgoing" : "incoming",
      createdAt: row.created_at,
    }));
  }

  createFriendRequest(requesterId: string, targetUsername: string): FriendRecord {
    const target = this.auth.getUserByUsername(targetUsername);
    if (!target) {
      throw new DbError(404, "USER_NOT_FOUND", "Target user not found");
    }
    if (target.id === requesterId) {
      throw new DbError(400, "INVALID_FRIEND", "Cannot add yourself as a friend");
    }

    return inTransaction(this.sqlite, () => {
      const existing = this.sqlite
        .prepare(
          `SELECT * FROM friendships
           WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)
           LIMIT 1`,
        )
        .get(requesterId, target.id, target.id, requesterId) as
        | {
            id: string;
            requester_id: string;
            addressee_id: string;
            status: "pending" | "accepted";
            created_at: number;
          }
        | undefined;

      if (existing) {
        if (
          existing.status === "pending" &&
          existing.requester_id === target.id &&
          existing.addressee_id === requesterId
        ) {
          this.sqlite
            .prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?")
            .run(existing.id);
          return {
            id: existing.id,
            userId: requesterId,
            friendUserId: target.id,
            friendUsername: target.username,
            friendDisplayName: target.display_name,
            status: "accepted",
            direction: "incoming",
            createdAt: existing.created_at,
          };
        }
        throw new DbError(
          409,
          "FRIENDSHIP_EXISTS",
          "Friendship or pending request already exists",
        );
      }

      const id = randomUUID();
      const now = Date.now();
      this.sqlite
        .prepare(
          "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
        )
        .run(id, requesterId, target.id, now);
      return {
        id,
        userId: requesterId,
        friendUserId: target.id,
        friendUsername: target.username,
        friendDisplayName: target.display_name,
        status: "pending",
        direction: "outgoing",
        createdAt: now,
      };
    });
  }

  acceptFriendRequest(friendshipId: string, userId: string): FriendRecord {
    const row = this.sqlite
      .prepare("SELECT * FROM friendships WHERE id = ?")
      .get(friendshipId) as
      | {
          id: string;
          requester_id: string;
          addressee_id: string;
          status: "pending" | "accepted";
          created_at: number;
        }
      | undefined;

    if (!row) {
      throw new DbError(404, "NOT_FOUND", "Friend request not found");
    }
    if (row.addressee_id !== userId) {
      throw new DbError(
        403,
        "FORBIDDEN",
        "Only the recipient can accept a friend request",
      );
    }
    if (row.status !== "accepted") {
      this.sqlite
        .prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?")
        .run(friendshipId);
    }

    const peer = this.auth.getUserById(row.requester_id);
    if (!peer) {
      throw new DbError(404, "USER_NOT_FOUND", "Requester not found");
    }
    return {
      id: row.id,
      userId,
      friendUserId: peer.id,
      friendUsername: peer.username,
      friendDisplayName: peer.display_name,
      status: "accepted",
      direction: "incoming",
      createdAt: row.created_at,
    };
  }

  deleteFriendship(
    friendshipId: string,
    userId: string,
  ): "deleted" | "not_found" | "forbidden" {
    const row = this.sqlite
      .prepare("SELECT requester_id, addressee_id FROM friendships WHERE id = ?")
      .get(friendshipId) as
      | { requester_id: string; addressee_id: string }
      | undefined;
    if (!row) return "not_found";
    if (row.requester_id !== userId && row.addressee_id !== userId) {
      return "forbidden";
    }
    this.sqlite
      .prepare("DELETE FROM friendships WHERE id = ?")
      .run(friendshipId);
    return "deleted";
  }

  createPairCode(input: {
    creatorUserId: string;
    creatorNodeId: string | null;
    maxUses: number;
    expiresInMinutes: number;
  }): PairCodeRecord {
    if (input.creatorNodeId) {
      const node = this.nodes.getNodeById(input.creatorNodeId);
      if (!node || node.ownerUserId !== input.creatorUserId) {
        throw new DbError(
          403,
          "FORBIDDEN",
          "nodeId does not belong to authenticated user",
        );
      }
    }
    const now = Date.now();
    const expiresAt = now + input.expiresInMinutes * 60_000;
    const code = `pair_${randomBytes(9).toString("base64url")}`;
    this.sqlite
      .prepare(
        "INSERT INTO pair_codes (code, creator_user_id, creator_node_id, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
      )
      .run(
        code,
        input.creatorUserId,
        input.creatorNodeId,
        input.maxUses,
        expiresAt,
        now,
      );
    return {
      code,
      creatorUserId: input.creatorUserId,
      creatorNodeId: input.creatorNodeId,
      expiresAt,
      maxUses: input.maxUses,
      usedCount: 0,
    };
  }

  redeemPairCode(
    code: string,
    redeemerUserId: string,
    isOnline?: (nodeId: string) => boolean,
  ): { creatorUserId: string; nodes: NodePresence[] } {
    const now = Date.now();
    const grantTtlMs = 30 * 24 * 60 * 60 * 1000;
    const creatorUserId = inTransaction(this.sqlite, () => {
      const row = this.sqlite
        .prepare("SELECT * FROM pair_codes WHERE code = ?")
        .get(code) as PairCodeRow | undefined;
      if (!row) {
        throw new DbError(404, "NOT_FOUND", "Pair code not found");
      }
      if (row.expires_at <= now || row.used_count >= row.max_uses) {
        throw new DbError(
          410,
          "PAIR_CODE_EXPIRED",
          "Pair code is expired or exhausted",
        );
      }
      const updated = this.sqlite
        .prepare(
          "UPDATE pair_codes SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses AND expires_at > ?",
        )
        .run(code, now);
      if (Number(updated.changes) === 0) {
        throw new DbError(
          410,
          "PAIR_CODE_EXPIRED",
          "Pair code is expired or exhausted",
        );
      }
      const grantExpiresAt = Math.max(row.expires_at, now + grantTtlMs);
      this.sqlite
        .prepare(
          "INSERT INTO pair_grants (id, user_a_id, user_b_id, pair_code, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          randomUUID(),
          row.creator_user_id,
          redeemerUserId,
          code,
          grantExpiresAt,
          now,
        );
      return row.creator_user_id;
    });

    const nodes = this.nodes.listNodesByOwner(creatorUserId, isOnline);
    return { creatorUserId, nodes };
  }
}
