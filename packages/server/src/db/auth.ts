import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { InviteRecord, UserProfile, UserRole } from "@agentshare/core";
import {
  DbError,
  inTransaction,
  toInviteRecord,
  toUserProfile,
  type InviteRow,
  type UserRow,
} from "./types.js";

export class AuthStore {
  constructor(private readonly sqlite: DatabaseSync) {}

  getSetting(key: string): string | null {
    const row = this.sqlite
      .prepare("SELECT value FROM server_settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.sqlite
      .prepare(
        "INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  getRelayEnabled(): boolean {
    return this.getSetting("relay_enabled") === "true";
  }

  setRelayEnabled(enabled: boolean): void {
    this.setSetting("relay_enabled", enabled ? "true" : "false");
  }

  countUsers(): number {
    const row = this.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM users")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  getUserById(id: string): UserRow | null {
    const row = this.sqlite
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(id) as UserRow | undefined;
    return row ?? null;
  }

  getUserByUsername(username: string): UserRow | null {
    const row = this.sqlite
      .prepare("SELECT * FROM users WHERE username = ?")
      .get(username.toLowerCase()) as UserRow | undefined;
    return row ?? null;
  }

  createUser(input: {
    username: string;
    displayName: string;
    passwordHash: string;
    role: UserRole;
  }): UserProfile {
    const now = Date.now();
    const id = randomUUID();
    const normalized = input.username.toLowerCase();
    try {
      this.sqlite
        .prepare(
          "INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          normalized,
          input.displayName,
          input.passwordHash,
          input.role,
          now,
        );
    } catch {
      throw new DbError(409, "USERNAME_TAKEN", "Username already exists");
    }
    return {
      id,
      username: normalized,
      displayName: input.displayName,
      role: input.role,
      createdAt: now,
    };
  }

  registerWithInvite(input: {
    inviteCode: string;
    username: string;
    displayName: string;
    passwordHash: string;
  }): UserProfile {
    const now = Date.now();
    const normalized = input.username.toLowerCase();
    return inTransaction(this.sqlite, () => {
      const invite = this.sqlite
        .prepare("SELECT * FROM invites WHERE code = ?")
        .get(input.inviteCode) as InviteRow | undefined;
      if (
        !invite ||
        invite.expires_at <= now ||
        invite.used_count >= invite.max_uses
      ) {
        throw new DbError(
          403,
          "INVALID_INVITE",
          "Invite code is invalid, expired, or exhausted",
        );
      }

      const existing = this.sqlite
        .prepare("SELECT id FROM users WHERE username = ?")
        .get(normalized) as { id: string } | undefined;
      if (existing) {
        throw new DbError(409, "USERNAME_TAKEN", "Username already exists");
      }

      const updated = this.sqlite
        .prepare(
          "UPDATE invites SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses AND expires_at > ?",
        )
        .run(input.inviteCode, now);
      if (Number(updated.changes) === 0) {
        throw new DbError(
          403,
          "INVALID_INVITE",
          "Invite code is invalid, expired, or exhausted",
        );
      }

      const id = randomUUID();
      this.sqlite
        .prepare(
          "INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          normalized,
          input.displayName,
          input.passwordHash,
          invite.role,
          now,
        );
      return {
        id,
        username: normalized,
        displayName: input.displayName,
        role: invite.role,
        createdAt: now,
      };
    });
  }

  createInvite(input: {
    code?: string;
    createdBy: string | null;
    role: UserRole;
    maxUses: number;
    expiresAt: number;
  }): InviteRecord {
    const now = Date.now();
    const code = input.code ?? `inv_${randomBytes(10).toString("hex")}`;
    this.sqlite
      .prepare(
        "INSERT INTO invites (code, created_by, role, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
      )
      .run(
        code,
        input.createdBy,
        input.role,
        input.maxUses,
        input.expiresAt,
        now,
      );
    return {
      code,
      createdBy: input.createdBy,
      role: input.role,
      maxUses: input.maxUses,
      usedCount: 0,
      expiresAt: input.expiresAt,
      createdAt: now,
    };
  }

  getInvite(code: string): InviteRecord | null {
    const row = this.sqlite
      .prepare("SELECT * FROM invites WHERE code = ?")
      .get(code) as InviteRow | undefined;
    return row ? toInviteRecord(row) : null;
  }

  findActiveAdminInvite(now = Date.now()): InviteRecord | null {
    const row = this.sqlite
      .prepare(
        "SELECT * FROM invites WHERE role = 'admin' AND used_count < max_uses AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(now) as InviteRow | undefined;
    return row ? toInviteRecord(row) : null;
  }

  listInvites(): InviteRecord[] {
    const rows = this.sqlite
      .prepare("SELECT * FROM invites ORDER BY created_at DESC")
      .all() as unknown as InviteRow[];
    return rows.map(toInviteRecord);
  }

  insertSession(input: {
    tokenHash: string;
    userId: string;
    expiresAt: number;
    createdAt: number;
  }): void {
    this.sqlite
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(input.tokenHash, input.userId, input.expiresAt, input.createdAt);
  }

  getSessionUser(tokenHash: string, now = Date.now()): UserProfile | null {
    const row = this.sqlite
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.role, u.created_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(tokenHash, now) as
      | {
          id: string;
          username: string;
          display_name: string;
          role: UserRole;
          created_at: number;
        }
      | undefined;
    return row ? toUserProfile(row) : null;
  }

  deleteSession(tokenHash: string): void {
    this.sqlite
      .prepare("DELETE FROM sessions WHERE token_hash = ?")
      .run(tokenHash);
  }
}
