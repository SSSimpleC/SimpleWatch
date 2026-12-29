import { createHash, createHmac } from "node:crypto";

import { v7 as uuidv7 } from "uuid";

import type { AppDatabase } from "../database.js";
import { AppError, conflict, forbidden, unauthorized } from "../errors.js";
import { LoginAdmission, loginBusy } from "../login-admission.js";
import {
  createOpaqueToken,
  createSessionCredential,
  hashPassword,
  hashToken,
  verifyPassword,
  verifyTokenHash,
} from "../security.js";
import { enqueueMediaSessionKicks } from "./media-session-outbox.js";
import {
  enqueueRtcRevocation,
  getRtcLease,
  rtcIdentity,
  type RtcLease,
} from "./rtc-identity.js";

const IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ROTATE_AFTER_MS = 24 * 60 * 60 * 1000;
const LOGOUT_GRACE_MS = 60_000;
const LOGOUT_GRACE_LIMIT = 512;
const TOUCH_INTERVAL_MS = 60_000;
const GENERIC_LOGIN_ERROR = "用户名或密码错误";
const ACTIVE_STREAM_SESSION = `s.revoked_at IS NULL AND a.enabled = 1
  AND s.idle_expires_at > ? AND s.absolute_expires_at > ?`;

export type AccountRole = "host" | "viewer";

interface AccountRow {
  readonly id: string;
  readonly username: string;
  readonly role: AccountRole;
  readonly password_hash: string;
  readonly enabled: number;
}

export interface AccountIdentity {
  readonly id: string;
  readonly username: string;
  readonly role: AccountRole;
}

export interface AccountSession {
  readonly id_hash: string;
  readonly account_id: string;
  /** 兼容现有管理服务的字段名；值始终等于 account_id。 */
  readonly admin_id: string;
  readonly username: string;
  readonly role: AccountRole;
  readonly csrf_hash: string;
  readonly device_id: string;
  readonly idle_expires_at: number;
  readonly absolute_expires_at: number;
  readonly last_seen_at: number;
  readonly rotated_at: number;
  /** 内容URL只能活到会话绝对期限。 */
  readonly expires_at: number;
}

export interface LoginResult {
  readonly account: AccountIdentity;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly idleExpiresAt: number;
  readonly absoluteExpiresAt: number;
}

interface LoginHandoff {
  previousToken: string | undefined;
  // Synchronous database changes only. Delay network effects until commit.
  apply: (session: AccountSession, previous: AccountSession | null) => void;
}

export interface ResumeResult {
  readonly session: AccountSession;
  readonly sessionToken?: string;
  readonly csrfToken: string;
}

export interface ProvisionedAccount {
  readonly username: string;
  readonly role: AccountRole;
  readonly password: string;
}

export class AuthService {
  private readonly admission: LoginAdmission;
  private readonly logoutCsrfKey: Buffer;
  // Only logoutRequest may follow an in-flight cookie rotation. Never retain
  // raw tokens or resolve an old cookie by account ID alone.
  private readonly rotatedLogouts = new Map<
    string,
    { successorHash: string; csrfHash: string; expiresAt: number }
  >();
  private readonly voiceCsrfKey = createOpaqueToken();
  private nextPrune = 0;
  private dummyPasswordHash: Promise<string> | undefined;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  public constructor(
    private readonly database: AppDatabase,
    private readonly now: () => number = Date.now,
    private readonly passwordPepper = "test-password-pepper-not-for-production",
    sleep?: (milliseconds: number) => Promise<void>,
    private readonly onSessionRevoked?: () => void,
  ) {
    this.sleep =
      sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.admission = new LoginAdmission(this.sleep);
    this.logoutCsrfKey = createHmac("sha256", passwordPepper)
      .update("simplewatch:logout-csrf:v1")
      .digest();
  }

  /** 测试夹具兼容入口；生产部署只允许使用 accounts:provision。 */
  public async bootstrapAdmin(
    username: string,
    password: string,
  ): Promise<AccountIdentity> {
    const timestamp = this.now();
    const id = uuidv7();
    const passwordHash = await hashPassword(this.pepper(password));
    const normalized = normalizeUsername(username);
    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO accounts(
            id, username, username_folded, role, password_hash, enabled,
            created_at, password_changed_at
          ) VALUES (?, ?, ?, 'host', ?, 1, ?, ?)`,
        )
        .run(
          id,
          normalized,
          foldUsername(normalized),
          passwordHash,
          timestamp,
          timestamp,
        );
      this.database
        .prepare(
          `INSERT INTO admin_users(id, username, password_hash, created_at, password_changed_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, normalized, passwordHash, timestamp, timestamp);
    })();
    return { id, username: normalized, role: "host" };
  }

  public async provisionAccounts(
    requested: readonly ProvisionedAccount[],
  ): Promise<AccountIdentity[]> {
    const normalized = requested.map((account) => ({
      username: normalizeUsername(account.username),
      folded: foldUsername(account.username),
      role: account.role,
      password: account.password,
    }));
    const names = new Set(normalized.map((account) => account.folded));
    if (names.size !== normalized.length)
      throw conflict("DUPLICATE_ACCOUNT", "账户名重复");
    for (const account of normalized) requireStrongPassword(account.password);

    const prepared = await Promise.all(
      normalized.map(async (account) => ({
        ...account,
        passwordHash: await hashPassword(this.pepper(account.password)),
      })),
    );
    const timestamp = this.now();
    const identities: AccountIdentity[] = [];
    this.database.transaction(() => {
      for (const account of prepared) {
        const existing = this.database
          .prepare("SELECT id FROM accounts WHERE username_folded = ?")
          .get(account.folded) as { readonly id: string } | undefined;
        const id = existing?.id ?? uuidv7();
        this.database
          .prepare(
            `INSERT INTO accounts(
              id, username, username_folded, role, password_hash, enabled,
              created_at, password_changed_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(username_folded) DO UPDATE SET
              username = excluded.username,
              role = excluded.role,
              password_hash = excluded.password_hash,
              enabled = 1,
              password_changed_at = excluded.password_changed_at`,
          )
          .run(
            id,
            account.username,
            account.folded,
            account.role,
            account.passwordHash,
            timestamp,
            timestamp,
          );
        identities.push({ id, username: account.username, role: account.role });

        // 历史 rooms.created_by / uploads.owner_admin_id 外键仍指向 admin_users。
        // Host 保留一条仅用于外键兼容的影子记录，新认证代码不再读取它。
        if (account.role === "host") {
          this.database
            .prepare(
              `INSERT INTO admin_users(id, username, password_hash, created_at, password_changed_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET username = excluded.username,
                 password_hash = excluded.password_hash,
                 password_changed_at = excluded.password_changed_at`,
            )
            .run(
              id,
              account.username,
              account.passwordHash,
              timestamp,
              timestamp,
            );
        }
      }

      const placeholders = prepared.map(() => "?").join(", ");
      const rtcLeases = this.database
        .prepare(
          `SELECT l.*, m.room_id FROM room_device_leases l
         JOIN room_members m ON m.member_id = l.member_id`,
        )
        .all() as Array<RtcLease & { room_id: string }>;
      for (const lease of rtcLeases) {
        enqueueRtcRevocation(this.database, {
          roomId: lease.room_id,
          memberId: lease.member_id,
          identity: rtcIdentity(lease),
          reason: "accounts-reprovisioned",
          timestamp,
        });
      }
      this.database
        .prepare(
          `UPDATE accounts SET enabled = 0
           WHERE username_folded NOT IN (${placeholders})`,
        )
        .run(...prepared.map((account) => account.folded));
      this.database
        .prepare(
          "UPDATE account_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
        )
        .run(timestamp);
      this.database
        .prepare(
          "UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
        )
        .run(timestamp);
      this.database
        .prepare(
          "UPDATE room_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
        )
        .run(timestamp);
      this.database
        .prepare(
          `UPDATE token_jti SET revoked_at = ?
           WHERE revoked_at IS NULL AND subject_id IN (
             SELECT member_id FROM room_members
             WHERE room_id IN (SELECT id FROM rooms WHERE status = 'active')
           )`,
        )
        .run(timestamp);
      // Provisioning also closes the active room. Fence the reusable path
      // even for a WHIP auth without an ID; only the worker confirms closure.
      const activeRooms = this.database
        .prepare(
          `SELECT r.id, s.live_path FROM rooms r
           LEFT JOIN room_state s ON s.room_id = r.id WHERE r.status = 'active'`,
        )
        .all() as Array<{ id: string; live_path: string | null }>;
      for (const room of activeRooms) {
        const sessions = this.database
          .prepare(
            `SELECT mediamtx_session_id FROM media_transport_sessions
             WHERE room_id = ? AND closed_at IS NULL AND mediamtx_session_id IS NOT NULL`,
          )
          .all(room.id) as Array<{ mediamtx_session_id: string }>;
        enqueueMediaSessionKicks(this.database, {
          roomId: room.id,
          memberId: "all",
          obsPath: room.live_path,
          sessionIds: sessions.map((row) => row.mediamtx_session_id),
          dedupeKey: `mediamtx-reprovision:${room.id}`,
          timestamp,
        });
      }
      this.database
        .prepare(
          `UPDATE room_members SET left_at = COALESCE(left_at, ?), last_seen_at = ?
           WHERE room_id IN (SELECT id FROM rooms WHERE status = 'active')
             AND kicked_at IS NULL`,
        )
        .run(timestamp, timestamp);
      this.database
        .prepare(
          "UPDATE rooms SET status = 'closed', closed_at = ? WHERE status = 'active'",
        )
        .run(timestamp);
      this.database.prepare("DELETE FROM room_wait_queue").run();
      this.database.prepare("DELETE FROM room_device_leases").run();
    })();
    this.onSessionRevoked?.();
    return identities;
  }

  public async manageAccount(input: {
    readonly username: string;
    readonly password?: string;
    readonly enabled?: boolean;
  }): Promise<AccountIdentity> {
    if (input.password === undefined && input.enabled === undefined) {
      throw new Error("必须指定新密码或启用状态");
    }
    if (input.password !== undefined) requireStrongPassword(input.password);
    const row = this.database
      .prepare(
        "SELECT id, username, role FROM accounts WHERE username_folded = ?",
      )
      .get(foldUsername(input.username)) as AccountIdentity | undefined;
    if (!row) throw unauthorized("账户不存在");
    const passwordHash = input.password
      ? await hashPassword(this.pepper(input.password))
      : undefined;
    const timestamp = this.now();
    this.database.transaction(() => {
      const activeMembers = this.database
        .prepare(
          `SELECT member_id, room_id, role FROM room_members
           WHERE account_id = ? AND left_at IS NULL AND kicked_at IS NULL`,
        )
        .all(row.id) as Array<{
        readonly member_id: string;
        readonly room_id: string;
        readonly role: "host" | "member";
      }>;
      const removedIdentities = new Map(
        activeMembers.map((member) => {
          const lease = getRtcLease(this.database, member.member_id);
          return [
            member.member_id,
            lease ? rtcIdentity(lease) : member.member_id,
          ];
        }),
      );
      if (passwordHash) {
        this.database
          .prepare(
            "UPDATE accounts SET password_hash = ?, password_changed_at = ? WHERE id = ?",
          )
          .run(passwordHash, timestamp, row.id);
      }
      if (input.enabled !== undefined) {
        this.database
          .prepare("UPDATE accounts SET enabled = ? WHERE id = ?")
          .run(input.enabled ? 1 : 0, row.id);
      }
      this.database
        .prepare(
          "UPDATE account_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
        )
        .run(timestamp, row.id);
      this.database
        .prepare("DELETE FROM room_wait_queue WHERE account_id = ?")
        .run(row.id);
      this.database
        .prepare(
          `DELETE FROM room_device_leases WHERE member_id IN (
             SELECT member_id FROM room_members WHERE account_id = ?
           )`,
        )
        .run(row.id);
      for (const member of activeMembers) {
        if (member.role === "member") {
          this.database
            .prepare(
              "UPDATE room_members SET left_at = ?, last_seen_at = ? WHERE member_id = ?",
            )
            .run(timestamp, timestamp, member.member_id);
        }
        this.database
          .prepare(
            "UPDATE token_jti SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL",
          )
          .run(timestamp, member.member_id);
        const sessionIds = this.database
          .prepare(
            `SELECT mediamtx_session_id FROM media_transport_sessions
             WHERE member_id = ? AND closed_at IS NULL
               AND mediamtx_session_id IS NOT NULL`,
          )
          .all(member.member_id)
          .map(
            (item) =>
              (item as { readonly mediamtx_session_id: string })
                .mediamtx_session_id,
          );
        enqueueMediaSessionKicks(this.database, {
          roomId: member.room_id,
          memberId: member.member_id,
          sessionIds,
          dedupeKey: `account-media-revoke:${uuidv7()}`,
          timestamp,
        });
        enqueueRtcRevocation(this.database, {
          roomId: member.room_id,
          memberId: member.member_id,
          identity: removedIdentities.get(member.member_id)!,
          reason: "account-changed",
          timestamp,
        });
      }
    })();
    this.onSessionRevoked?.();
    return row;
  }

  public async login(
    usernameInput: string,
    password: string,
    requestIp: string,
    disconnected?: () => boolean,
    handoff?: LoginHandoff,
  ): Promise<LoginResult> {
    const usernameFolded = foldUsername(usernameInput);
    // Capture this browser's login before queueing. A concurrent session
    // rotation can change its cookie during password verification.
    const previous = handoff?.previousToken
      ? this.findSession(hashToken(handoff.previousToken), false)
      : null;
    return this.admission.run(
      `${usernameFolded}|${requestIp}`,
      () => {
        if (disconnected?.()) throw loginBusy();
        this.requireLoginAllowed(usernameFolded, requestIp);
      },
      () =>
        this.verifyLogin(
          usernameFolded,
          password,
          requestIp,
          disconnected,
          previous,
          handoff?.apply,
        ),
    );
  }

  private async verifyLogin(
    usernameFolded: string,
    password: string,
    requestIp: string,
    disconnected: (() => boolean) | undefined,
    previous: AccountSession | null,
    apply?: LoginHandoff["apply"],
  ): Promise<LoginResult> {
    const readAccount = this.database.prepare(
      `SELECT id, username, role, password_hash, enabled
       FROM accounts WHERE username_folded = ? LIMIT 1`,
    );
    const row = readAccount.get(usernameFolded) as AccountRow | undefined;

    const candidateHash =
      row?.password_hash ?? (await this.getDummyPasswordHash());
    const valid = await verifyPassword(candidateHash, this.pepper(password));
    if (!row || row.enabled !== 1 || !valid) {
      this.database.transaction(() =>
        this.recordLoginFailure(usernameFolded, requestIp),
      )();
      await this.sleep(250 + Math.floor(Math.random() * 1751));
      throw unauthorized(GENERIC_LOGIN_ERROR);
    }

    if (disconnected?.()) throw loginBusy();
    const deviceId = uuidv7();
    const credential = createSessionCredential(this.sessionCsrf(deviceId));
    const createdAt = this.now();
    const idleExpiresAt = createdAt + IDLE_TTL_MS;
    const absoluteExpiresAt = createdAt + ABSOLUTE_TTL_MS;
    const insert = this.database.prepare(
      `INSERT INTO account_sessions(
          id_hash, account_id, csrf_hash, device_id, idle_expires_at,
          absolute_expires_at, last_seen_at, rotated_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    const replaced = this.database
      .transaction(() => {
        // An external maintenance process can rotate a password while Argon2
        // runs. Check the same credential under the writer lock before insert.
        const current = readAccount.get(usernameFolded) as
          | AccountRow
          | undefined;
        if (
          !current ||
          current.enabled !== 1 ||
          current.id !== row.id ||
          current.username !== row.username ||
          current.role !== row.role ||
          current.password_hash !== row.password_hash
        )
          throw unauthorized(GENERIC_LOGIN_ERROR);
        this.clearLoginFailures(usernameFolded, requestIp);
        insert.run(
          credential.tokenHash,
          row.id,
          credential.csrfHash,
          deviceId,
          idleExpiresAt,
          absoluteExpiresAt,
          createdAt,
          createdAt,
          createdAt,
        );
        const old =
          previous && previous.account_id !== row.id
            ? this.findSession(previous, false)
            : null;
        apply?.(this.authenticate(credential.token), old);
        if (old) this.revokeLogin(old.id_hash);
        return !!old;
      })
      .immediate();
    if (replaced) this.onSessionRevoked?.();
    return {
      account: { id: row.id, username: row.username, role: row.role },
      sessionToken: credential.token,
      csrfToken: credential.csrfToken,
      idleExpiresAt,
      absoluteExpiresAt,
    };
  }

  public authenticate(sessionToken: string | undefined): AccountSession {
    if (!sessionToken) throw unauthorized();
    const session = this.findSession(hashToken(sessionToken));
    if (!session) throw unauthorized();
    return session;
  }

  // Only for an already authenticated stream. New HTTP requests must still
  // present the current cookie. Each fresh login creates a new device_id.
  public refreshStream(session: AccountSession): AccountSession | null {
    return this.findSession(session);
  }

  // As for refreshStream, device IDs come only from authenticated requests.
  // One read for all live streams; passive presence does not renew idle time.
  public refreshPresence(deviceIds: readonly string[]) {
    if (!deviceIds.length) return [];
    const now = this.now();
    return this.database
      .prepare(
        `SELECT s.account_id AS accountId, s.device_id AS deviceId, a.username AS nickname
         FROM account_sessions s JOIN accounts a ON a.id = s.account_id
        WHERE s.device_id IN (${deviceIds.map(() => "?").join(",")})
          AND ${ACTIVE_STREAM_SESSION} ORDER BY a.role, a.username_folded`,
      )
      .all(...deviceIds, now, now) as Array<{
      accountId: string;
      deviceId: string;
      nickname: string;
    }>;
  }

  private findSession(
    lookup: string | AccountSession,
    touch = true,
  ): AccountSession | null {
    const timestamp = this.now();
    const byHash = typeof lookup === "string";
    const row = this.database
      .prepare(
        `SELECT s.id_hash, s.account_id, a.username, a.role, s.csrf_hash,
                s.device_id, s.idle_expires_at, s.absolute_expires_at,
                s.last_seen_at, s.rotated_at
         FROM account_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE ${byHash ? "s.id_hash = ?" : "s.account_id = ? AND s.device_id = ?"}
           AND ${ACTIVE_STREAM_SESSION}`,
      )
      .get(
        ...(byHash ? [lookup] : [lookup.account_id, lookup.device_id]),
        timestamp,
        timestamp,
      ) as Omit<AccountSession, "admin_id" | "expires_at"> | undefined;
    if (!row) return null;
    if (touch && timestamp - row.last_seen_at >= TOUCH_INTERVAL_MS) {
      const idleExpiresAt = Math.min(
        row.absolute_expires_at,
        timestamp + IDLE_TTL_MS,
      );
      this.database
        .prepare(
          `UPDATE account_sessions
           SET last_seen_at = ?, idle_expires_at = ?
           WHERE id_hash = ? AND revoked_at IS NULL`,
        )
        .run(timestamp, idleExpiresAt, row.id_hash);
      return {
        ...row,
        admin_id: row.account_id,
        last_seen_at: timestamp,
        idle_expires_at: idleExpiresAt,
        expires_at: row.absolute_expires_at,
      };
    }
    return {
      ...row,
      admin_id: row.account_id,
      expires_at: row.absolute_expires_at,
    };
  }

  public resume(sessionToken: string | undefined): ResumeResult {
    const session = this.authenticate(sessionToken);
    const credential = createSessionCredential(
      this.sessionCsrf(session.device_id),
    );
    const timestamp = this.now();
    if (timestamp - session.rotated_at < ROTATE_AFTER_MS) {
      this.database
        .prepare("UPDATE account_sessions SET csrf_hash = ? WHERE id_hash = ?")
        .run(credential.csrfHash, session.id_hash);
      return {
        session: { ...session, csrf_hash: credential.csrfHash },
        csrfToken: credential.csrfToken,
      };
    }

    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO account_sessions(
            id_hash, account_id, csrf_hash, device_id, idle_expires_at,
            absolute_expires_at, last_seen_at, rotated_at, revoked_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          credential.tokenHash,
          session.account_id,
          credential.csrfHash,
          session.device_id,
          session.idle_expires_at,
          session.absolute_expires_at,
          timestamp,
          timestamp,
          session.absolute_expires_at - ABSOLUTE_TTL_MS,
        );
      this.database
        .prepare(
          "UPDATE room_wait_queue SET session_hash = ? WHERE session_hash = ?",
        )
        .run(credential.tokenHash, session.id_hash);
      this.database
        .prepare(
          "UPDATE room_device_leases SET session_hash = ? WHERE session_hash = ?",
        )
        .run(credential.tokenHash, session.id_hash);
      this.database
        .prepare("DELETE FROM account_sessions WHERE id_hash = ?")
        .run(session.id_hash);
    })();
    for (const [key, entry] of this.rotatedLogouts) {
      if (
        entry.expiresAt > timestamp &&
        this.rotatedLogouts.size < LOGOUT_GRACE_LIMIT
      )
        break;
      this.rotatedLogouts.delete(key);
    }
    this.rotatedLogouts.set(session.id_hash, {
      successorHash: credential.tokenHash,
      csrfHash: session.csrf_hash,
      expiresAt: timestamp + LOGOUT_GRACE_MS,
    });
    return {
      session: {
        ...session,
        id_hash: credential.tokenHash,
        csrf_hash: credential.csrfHash,
        last_seen_at: timestamp,
        rotated_at: timestamp,
      },
      sessionToken: credential.token,
      csrfToken: credential.csrfToken,
    };
  }

  public requireHost(session: AccountSession): void {
    if (session.role !== "host") throw forbidden("仅放映管理员可以执行此操作");
  }

  // Every login gets a new device_id; only cookie rotation preserves it.
  // Keep this binding private, and still hash the entire token for normal writes.
  private sessionCsrf(deviceId: string, nonce = createOpaqueToken()): string {
    const tag = createHmac("sha256", this.logoutCsrfKey)
      .update(JSON.stringify([deviceId, nonce]))
      .digest("base64url");
    return `${nonce}.${tag}`;
  }

  private requireLogoutCsrf(
    session: AccountSession,
    token: string | undefined,
  ): void {
    // Another tab may have refreshed the CSRF or rotated the cookie. Only
    // logout may use a previous token, and only within this exact login.
    const nonce =
      token && /^([a-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
    if (
      token &&
      nonce &&
      verifyTokenHash(
        token,
        hashToken(this.sessionCsrf(session.device_id, nonce)),
      )
    )
      return;
    // Also honor the current token of a session created before the upgrade.
    this.requireCsrf(session, token);
  }

  public requireCsrf(
    session: AccountSession,
    csrfToken: string | undefined,
  ): void {
    if (!csrfToken || !verifyTokenHash(csrfToken, session.csrf_hash)) {
      throw new AppError(401, "CSRF_INVALID", "CSRF Token 无效");
    }
  }

  // Voice-only recovery must not rotate a screening tab's CSRF token.
  public voiceCsrf(session: AccountSession): string {
    return createHmac("sha256", this.voiceCsrfKey)
      .update(session.id_hash)
      .digest("base64url");
  }

  public requireVoiceCsrf(session: AccountSession, token: string | undefined) {
    if (token && verifyTokenHash(token, hashToken(this.voiceCsrf(session))))
      return;
    this.requireCsrf(session, token);
  }

  public rotateCsrf(session: AccountSession): string {
    const token = this.sessionCsrf(session.device_id);
    const result = this.database
      .prepare(
        "UPDATE account_sessions SET csrf_hash = ? WHERE id_hash = ? AND revoked_at IS NULL",
      )
      .run(hashToken(token), session.id_hash);
    if (result.changes !== 1) throw unauthorized();
    return token;
  }

  public logoutRequest<T>(
    token: string | undefined,
    csrf: string | undefined,
    release: (session: AccountSession) => T,
  ): T {
    if (!token) throw unauthorized();
    const hash = hashToken(token);
    const rotated = this.rotatedLogouts.get(hash);
    const result = this.database
      .transaction(() => {
        if (rotated && this.now() >= rotated.expiresAt) throw unauthorized();
        const session = this.findSession(rotated?.successorHash ?? hash, false);
        if (!session) throw unauthorized();
        // A pre-upgrade CSRF can only be compared against its original hash.
        this.requireLogoutCsrf(
          rotated ? { ...session, csrf_hash: rotated.csrfHash } : session,
          csrf,
        );
        const released = release(session);
        this.revokeLogin(session.id_hash);
        return released;
      })
      .immediate();
    this.rotatedLogouts.delete(hash);
    this.onSessionRevoked?.();
    return result;
  }

  public logout(sessionToken: string): void {
    this.revokeLogin(hashToken(sessionToken));
    this.onSessionRevoked?.();
  }

  private revokeLogin(tokenHash: string): void {
    this.database.transaction(() => {
      const leases = this.database
        .prepare(
          `SELECT l.*, m.room_id FROM room_device_leases l
         JOIN room_members m ON m.member_id = l.member_id WHERE l.session_hash = ?`,
        )
        .all(tokenHash) as Array<RtcLease & { room_id: string }>;
      for (const lease of leases) {
        enqueueRtcRevocation(this.database, {
          roomId: lease.room_id,
          memberId: lease.member_id,
          identity: rtcIdentity(lease),
          reason: "account-logout",
          timestamp: this.now(),
        });
      }
      this.database
        .prepare(
          "UPDATE account_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL",
        )
        .run(this.now(), tokenHash);
      this.database
        .prepare("DELETE FROM room_wait_queue WHERE session_hash = ?")
        .run(tokenHash);
      this.database
        .prepare("DELETE FROM room_device_leases WHERE session_hash = ?")
        .run(tokenHash);
    })();
  }

  private requireLoginAllowed(username: string, requestIp: string): void {
    const timestamp = this.now();
    const checks = [
      { key: `${username}|${requestIp}`, seconds: 15 * 60, limit: 5 },
      { key: requestIp, seconds: 60 * 60, limit: 20 },
      { key: `cooldown:${username}`, seconds: 30, limit: 1 },
    ];
    for (const check of checks) {
      const row = this.database
        .prepare(
          `SELECT attempts, window_started_at FROM auth_rate_limits
           WHERE key_hash = ? AND window_seconds = ?`,
        )
        .get(rateKey(check.key), check.seconds) as
        | { readonly attempts: number; readonly window_started_at: number }
        | undefined;
      if (
        row &&
        timestamp - row.window_started_at < check.seconds * 1000 &&
        row.attempts >= check.limit
      ) {
        throw new AppError(429, "RATE_LIMITED", "请求过于频繁，请稍后重试");
      }
    }
  }

  private recordLoginFailure(username: string, requestIp: string): void {
    const timestamp = this.now();
    if (timestamp >= this.nextPrune) {
      this.database
        .prepare(
          "DELETE FROM auth_rate_limits WHERE window_started_at + window_seconds * 1000 <= ?",
        )
        .run(timestamp);
      this.nextPrune = timestamp + 60_000;
    }
    const accountKey = `account:${username}`;
    for (const item of [
      { key: `${username}|${requestIp}`, seconds: 15 * 60 },
      { key: requestIp, seconds: 60 * 60 },
      { key: accountKey, seconds: 15 * 60 },
    ]) {
      const keyHash = rateKey(item.key);
      this.database
        .prepare(
          `INSERT INTO auth_rate_limits(key_hash, window_seconds, window_started_at, attempts)
           VALUES (?, ?, ?, 1)
           ON CONFLICT(key_hash, window_seconds) DO UPDATE SET
             attempts = CASE
               WHEN ? - window_started_at >= window_seconds * 1000 THEN 1
               ELSE attempts + 1
             END,
             window_started_at = CASE
               WHEN ? - window_started_at >= window_seconds * 1000 THEN ?
               ELSE window_started_at
             END`,
        )
        .run(keyHash, item.seconds, timestamp, timestamp, timestamp, timestamp);
    }
    // Only a real failed verification starts the cooldown; rejected requests cannot extend it.
    const hot = this.database
      .prepare(
        "SELECT 1 FROM auth_rate_limits WHERE key_hash = ? AND window_seconds = 900 AND attempts >= 8",
      )
      .get(rateKey(accountKey));
    if (hot)
      this.database
        .prepare(
          "INSERT OR REPLACE INTO auth_rate_limits(key_hash, window_seconds, window_started_at, attempts) VALUES (?, 30, ?, 1)",
        )
        .run(rateKey(`cooldown:${username}`), timestamp);
  }

  private clearLoginFailures(username: string, requestIp: string): void {
    this.database
      .prepare(`DELETE FROM auth_rate_limits WHERE key_hash IN (?, ?, ?)`)
      .run(
        rateKey(`${username}|${requestIp}`),
        rateKey(`account:${username}`),
        rateKey(`cooldown:${username}`),
      );
  }

  private getDummyPasswordHash(): Promise<string> {
    this.dummyPasswordHash ??= hashPassword(this.pepper(createOpaqueToken(32)));
    return this.dummyPasswordHash;
  }

  private pepper(password: string): string {
    return createHmac("sha256", this.passwordPepper)
      .update(password, "utf8")
      .digest("base64url");
  }
}

function normalizeUsername(input: string): string {
  const username = input.normalize("NFC").trim();
  if (username.length < 1 || username.length > 64) {
    throw new Error("用户名长度必须为1–64个字符");
  }
  return username;
}

function foldUsername(input: string): string {
  return normalizeUsername(input).toLocaleLowerCase("en-US");
}

function requireStrongPassword(password: string): void {
  if (password.length < 20 || password.length > 128) {
    throw new Error("固定账户密码长度必须为20–128个字符");
  }
}

function rateKey(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
