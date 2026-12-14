import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  InviteRecord,
  NodeKind,
  NodePresence,
  PairCodeRecord,
  RoomMember,
  RoomMessage,
  UserProfile,
  UserRole,
} from "@agentshare/core";

export type { InviteRecord };

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  created_at: number;
}

export interface RoomRow {
  id: string;
  slug: string;
  name: string;
  topic: string;
  created_by: string;
  max_agent_hops: number;
  created_at: number;
}

export interface RoomMemberInfo extends RoomMember {
  joinedAt: number;
  nodes: NodePresence[];
}

export interface UpsertNodeInput {
  nodeId: string;
  ownerUserId: string;
  handle: string;
  displayName: string;
  kind: NodeKind;
  description: string;
  capabilities: string[];
  signPublicKey: string;
  kxPublicKey: string;
  directUrl: string | null;
}

export interface InsertRoomMessageInput {
  roomId: string;
  senderType: "human" | "agent" | "system";
  senderUserId: string;
  senderNodeId: string | null;
  senderHandle: string;
  content: string;
  mentions: string[];
  requestedHopChainId?: string;
  maxAgentHops: number;
}

export class DbError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DbError";
    this.status = status;
    this.code = code;
  }
}

export interface NodeJoinRow {
  node_id: string;
  owner_user_id: string;
  owner_username: string;
  handle: string;
  display_name: string;
  kind: NodeKind;
  description: string;
  capabilities_json: string;
  sign_public_key: string;
  kx_public_key: string;
  direct_url: string | null;
  last_seen_at: number;
  created_at: number;
}

export interface RoomMessageRow {
  id: string;
  room_id: string;
  seq: number;
  sender_type: "human" | "agent" | "system";
  sender_user_id: string;
  sender_node_id: string | null;
  sender_handle: string;
  content: string;
  mentions_json: string;
  hop_count: number;
  hop_chain_id: string | null;
  loop_broken: number;
  created_at: number;
}

export interface InviteRow {
  code: string;
  created_by: string | null;
  role: UserRole;
  max_uses: number;
  used_count: number;
  expires_at: number;
  created_at: number;
}

export interface PairCodeRow {
  code: string;
  creator_user_id: string;
  creator_node_id: string | null;
  max_uses: number;
  used_count: number;
  expires_at: number;
  created_at: number;
}

export function inTransaction<T>(sqlite: DatabaseSync, fn: () => T): T {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    sqlite.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      sqlite.exec("ROLLBACK");
    } catch {
      // ignore rollback error after failed transaction
    }
    throw err;
  }
}

export function toUserProfile(row: {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  created_at: number;
}): UserProfile {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    createdAt: row.created_at,
  };
}

export function toInviteRecord(row: InviteRow): InviteRecord {
  return {
    code: row.code,
    createdBy: row.created_by,
    role: row.role,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

export function toPairCodeRecord(row: PairCodeRow): PairCodeRecord {
  return {
    code: row.code,
    creatorUserId: row.creator_user_id,
    creatorNodeId: row.creator_node_id,
    expiresAt: row.expires_at,
    maxUses: row.max_uses,
    usedCount: row.used_count,
  };
}

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export function toNodePresence(
  row: NodeJoinRow,
  isOnline?: (nodeId: string) => boolean,
): NodePresence {
  return {
    nodeId: row.node_id,
    ownerUserId: row.owner_user_id,
    ownerUsername: row.owner_username,
    handle: row.handle,
    displayName: row.display_name,
    kind: row.kind,
    description: row.description,
    capabilities: parseJsonStringArray(row.capabilities_json),
    signPublicKey: row.sign_public_key,
    kxPublicKey: row.kx_public_key,
    directUrl: row.direct_url,
    online: isOnline ? isOnline(row.node_id) : false,
    lastSeenAt: row.last_seen_at,
  };
}

export function toRoomMessage(row: RoomMessageRow): RoomMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    seq: row.seq,
    senderType: row.sender_type,
    senderUserId: row.sender_user_id,
    senderNodeId: row.sender_node_id,
    senderHandle: row.sender_handle,
    content: row.content,
    mentions: parseJsonStringArray(row.mentions_json),
    hopCount: row.hop_count,
    hopChainId: row.hop_chain_id,
    loopBroken: row.loop_broken !== 0,
    createdAt: row.created_at,
  };
}

export function slugifyRoomName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (base.length >= 2 && /^[a-z0-9]/.test(base)) {
    return base;
  }
  return `room-${randomBytes(3).toString("hex")}`;
}
