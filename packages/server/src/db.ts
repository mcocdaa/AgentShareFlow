import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  FriendRecord,
  InboxItem,
  InviteRecord,
  NodePresence,
  PairCodeRecord,
  RoomMessage,
  RoomSummary,
  UserProfile,
  UserRole,
} from "@agentshare/core";
import { AuthStore } from "./db/auth.js";
import { NodeStore } from "./db/nodes.js";
import { RoomStore } from "./db/rooms.js";
import { initSchema } from "./db/schema.js";
import { SocialStore } from "./db/social.js";
import {
  DbError,
  type InsertRoomMessageInput,
  type RoomMemberInfo,
  type RoomRow,
  type UpsertNodeInput,
  type UserRow,
} from "./db/types.js";

export {
  DbError,
  type InsertRoomMessageInput,
  type InviteRecord,
  type RoomMemberInfo,
  type RoomRow,
  type UpsertNodeInput,
  type UserRow,
};

export class ServerDb {
  readonly sqlite: DatabaseSync;
  readonly auth: AuthStore;
  readonly nodes: NodeStore;
  readonly social: SocialStore;
  readonly rooms: RoomStore;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec("PRAGMA journal_mode = WAL;");
    this.sqlite.exec("PRAGMA foreign_keys = ON;");
    initSchema(this.sqlite);

    this.auth = new AuthStore(this.sqlite);
    this.nodes = new NodeStore(this.sqlite);
    this.social = new SocialStore(this.sqlite, this.auth, this.nodes);
    this.rooms = new RoomStore(this.sqlite, this.auth, this.nodes);
  }

  close(): void {
    this.sqlite.close();
  }

  listTableNames(): string[] {
    const rows = this.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  // Settings, users, invites, and sessions
  getSetting(key: string): string | null {
    return this.auth.getSetting(key);
  }

  setSetting(key: string, value: string): void {
    this.auth.setSetting(key, value);
  }

  getRelayEnabled(): boolean {
    return this.auth.getRelayEnabled();
  }

  setRelayEnabled(enabled: boolean): void {
    this.auth.setRelayEnabled(enabled);
  }

  countUsers(): number {
    return this.auth.countUsers();
  }

  getUserById(id: string): UserRow | null {
    return this.auth.getUserById(id);
  }

  getUserByUsername(username: string): UserRow | null {
    return this.auth.getUserByUsername(username);
  }

  createUser(input: {
    username: string;
    displayName: string;
    passwordHash: string;
    role: UserRole;
  }): UserProfile {
    return this.auth.createUser(input);
  }

  registerWithInvite(input: {
    inviteCode: string;
    username: string;
    displayName: string;
    passwordHash: string;
  }): UserProfile {
    return this.auth.registerWithInvite(input);
  }

  createInvite(input: {
    code?: string;
    createdBy: string | null;
    role: UserRole;
    maxUses: number;
    expiresAt: number;
  }): InviteRecord {
    return this.auth.createInvite(input);
  }

  getInvite(code: string): InviteRecord | null {
    return this.auth.getInvite(code);
  }

  findActiveAdminInvite(now = Date.now()): InviteRecord | null {
    return this.auth.findActiveAdminInvite(now);
  }

  listInvites(): InviteRecord[] {
    return this.auth.listInvites();
  }

  insertSession(input: {
    tokenHash: string;
    userId: string;
    expiresAt: number;
    createdAt: number;
  }): void {
    this.auth.insertSession(input);
  }

  getSessionUser(tokenHash: string, now = Date.now()): UserProfile | null {
    return this.auth.getSessionUser(tokenHash, now);
  }

  deleteSession(tokenHash: string): void {
    this.auth.deleteSession(tokenHash);
  }

  // Nodes and peer authorization
  upsertNode(
    input: UpsertNodeInput,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence {
    return this.nodes.upsertNode(input, isOnline);
  }

  touchNodeLastSeen(nodeId: string, ts = Date.now()): void {
    this.nodes.touchNodeLastSeen(nodeId, ts);
  }

  getNodeById(
    nodeId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence | null {
    return this.nodes.getNodeById(nodeId, isOnline);
  }

  getNodeByHandleOrId(
    handleOrId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence | null {
    return this.nodes.getNodeByHandleOrId(handleOrId, isOnline);
  }

  deleteNode(
    nodeId: string,
    ownerUserId: string,
  ): "deleted" | "not_found" | "forbidden" {
    return this.nodes.deleteNode(nodeId, ownerUserId);
  }

  listNodesByOwner(
    ownerUserId: string,
    isOnline?: (nodeId: string) => boolean,
  ): NodePresence[] {
    return this.nodes.listNodesByOwner(ownerUserId, isOnline);
  }

  arePeersAuthorized(userAId: string, userBId: string, now = Date.now()): boolean {
    return this.nodes.arePeersAuthorized(userAId, userBId, now);
  }

  listAuthorizedPeerUserIds(userId: string, now = Date.now()): string[] {
    return this.nodes.listAuthorizedPeerUserIds(userId, now);
  }

  listAuthorizedNodes(
    userId: string,
    isOnline?: (nodeId: string) => boolean,
    now = Date.now(),
  ): NodePresence[] {
    return this.nodes.listAuthorizedNodes(userId, isOnline, now);
  }

  // Friendships and pair codes
  listFriends(userId: string): FriendRecord[] {
    return this.social.listFriends(userId);
  }

  createFriendRequest(requesterId: string, targetUsername: string): FriendRecord {
    return this.social.createFriendRequest(requesterId, targetUsername);
  }

  acceptFriendRequest(friendshipId: string, userId: string): FriendRecord {
    return this.social.acceptFriendRequest(friendshipId, userId);
  }

  deleteFriendship(
    friendshipId: string,
    userId: string,
  ): "deleted" | "not_found" | "forbidden" {
    return this.social.deleteFriendship(friendshipId, userId);
  }

  createPairCode(input: {
    creatorUserId: string;
    creatorNodeId: string | null;
    maxUses: number;
    expiresInMinutes: number;
  }): PairCodeRecord {
    return this.social.createPairCode(input);
  }

  redeemPairCode(
    code: string,
    redeemerUserId: string,
    isOnline?: (nodeId: string) => boolean,
  ): { creatorUserId: string; nodes: NodePresence[] } {
    return this.social.redeemPairCode(code, redeemerUserId, isOnline);
  }

  // Rooms, messages, and mention inbox
  findRoomByIdOrSlug(idOrSlug: string): RoomRow | null {
    return this.rooms.findRoomByIdOrSlug(idOrSlug);
  }

  createRoom(input: {
    name: string;
    slug?: string;
    topic?: string;
    createdBy: string;
    maxAgentHops?: number;
  }): RoomSummary {
    return this.rooms.createRoom(input);
  }

  isRoomMember(roomId: string, userId: string): boolean {
    return this.rooms.isRoomMember(roomId, userId);
  }

  addRoomMember(roomId: string, userId: string, role = "member"): void {
    this.rooms.addRoomMember(roomId, userId, role);
  }

  listRoomMemberUserIds(roomId: string): string[] {
    return this.rooms.listRoomMemberUserIds(roomId);
  }

  listRoomMembers(
    roomId: string,
    isOnline?: (nodeId: string) => boolean,
  ): RoomMemberInfo[] {
    return this.rooms.listRoomMembers(roomId, isOnline);
  }

  getRoomSummaryForUser(roomId: string, userId: string): RoomSummary | null {
    return this.rooms.getRoomSummaryForUser(roomId, userId);
  }

  listRoomsForUser(userId: string): RoomSummary[] {
    return this.rooms.listRoomsForUser(userId);
  }

  insertRoomMessage(input: InsertRoomMessageInput): RoomMessage {
    return this.rooms.insertRoomMessage(input);
  }

  listRoomMessages(roomId: string, sinceSeq = 0, limit = 50): RoomMessage[] {
    return this.rooms.listRoomMessages(roomId, sinceSeq, limit);
  }

  markRoomRead(roomId: string, userId: string, seq: number): void {
    this.rooms.markRoomRead(roomId, userId, seq);
  }

  getInboxForUser(
    userId: string,
    opts?: { handle?: string; unreadOnly?: boolean; limit?: number },
  ): InboxItem[] {
    return this.rooms.getInboxForUser(userId, opts);
  }
}
