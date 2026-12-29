import { v7 as uuidv7 } from "uuid";

import {
  SCREENING_CAPACITY,
  type PlaybackProgress,
  type RoomCommandRequest,
  type RoomSnapshot,
  type TransportAnchor,
  type UpdateRoomRequest,
} from "@simplewatch/contracts";

import type { AppDatabase } from "../database.js";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from "../errors.js";
import { createOpaqueToken, hashToken, verifyTokenHash } from "../security.js";
import type { AccountSession } from "./auth-service.js";
import { enqueueMediaSessionKicks } from "./media-session-outbox.js";
import type { ProgramService } from "./program-service.js";
import {
  enqueueRtcRevocation,
  getRtcLease,
  isRtcIdentityActive,
  rtcIdentity,
} from "./rtc-identity.js";

interface RoomSessionRow {
  readonly id_hash: string;
  readonly room_id: string;
  readonly member_id: string;
  readonly nickname: string;
  readonly csrf_hash: string;
  readonly expires_at: number;
  readonly role: "host" | "member";
}

interface RoomStateRow {
  readonly room_id: string;
  readonly revision: number;
  readonly mode: "idle" | "vod" | "live";
  readonly media_id: string | null;
  readonly live_path: string | null;
  readonly transport_json: string | null;
  readonly host_member_id: string;
  readonly program_queue_id: string | null;
  readonly current_program_item_id: string | null;
}

interface MediaRow {
  readonly id: string;
  readonly display_name: string;
  readonly duration_ms: number | null;
}

interface MemberRow {
  readonly member_id: string;
  readonly account_id: string | null;
  readonly nickname: string;
  readonly role: "host" | "member";
  readonly last_seen_at: number;
}

interface EntryOptions {
  readonly forceTakeover?: boolean;
  readonly expectedRoomId?: string | undefined;
}

export interface RoomIdentity {
  readonly sessionHash: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly acquiredAt: number;
  readonly roomId: string;
  readonly memberId: string;
  readonly nickname: string;
  readonly role: "host" | "member";
  readonly csrfHash: string;
  readonly expiresAt: number;
}

// Not a credential. Rotation of the cookie preserves the marker; reacquiring
// the same member from another device does not.
export function roomSeatStamp(
  roomId: string,
  memberId: string,
  deviceId: string,
  acquiredAt: number,
): string {
  return hashToken(`seat:${roomId}:${memberId}:${deviceId}:${acquiredAt}`);
}

export type AccountRoomEntry =
  | {
      readonly state: "room";
      readonly roomId: string;
      readonly memberId: string;
      readonly nickname: string;
      readonly role: "host" | "member";
      readonly tookOverSessionHash: string | null;
      readonly broadcastReset?: boolean;
    }
  | {
      readonly state: "waiting";
      readonly reason: "no-room" | "room-full" | "left" | "removed";
      readonly roomId: string | null;
      readonly position: number | null;
    }
  | {
      readonly state: "taken-over";
      readonly roomId: string;
      readonly memberId: string;
    };

// The lobby's EventSource checks in every two seconds. This is intentionally
// shorter than a login session, and never expires a seat already in use.
const WAIT_PRIORITY_MS = 30_000;

export class RoomService {
  // One API process serves the fixed accounts. A short-lived queue heartbeat
  // survives tab changes and cookie rotation, not unrelated API traffic.
  private readonly waitSeenAt = new Map<string, number>();
  private readonly startedAt: number;

  public constructor(
    private readonly database: AppDatabase,
    private readonly programService: ProgramService,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = this.now();
  }

  public createAccountRoom(
    session: AccountSession,
    livePath = createOpaqueToken(24),
  ): AccountRoomEntry & { readonly state: "room" } {
    if (session.role !== "host") throw forbidden("仅放映管理员可以创建房间");
    const roomId = uuidv7();
    const memberId = uuidv7();
    const timestamp = this.now();
    const passwordHash = "fixed-account-auth";
    try {
      this.database.transaction(() => {
        // Migration 001 requires max_members = 5. Keep that legacy sentinel
        // for deployed SQLite files; admission is governed by SCREENING_CAPACITY.
        this.database
          .prepare(
            `INSERT INTO rooms(
              id, password_hash, status, max_members, created_by, created_at, closed_at
            ) VALUES (?, ?, 'active', 5, ?, ?, NULL)`,
          )
          .run(roomId, passwordHash, session.account_id, timestamp);
        this.database
          .prepare(
            `INSERT INTO room_members(
              member_id, room_id, nickname, nickname_folded, role,
              joined_at, last_seen_at, left_at, kicked_at, account_id
            ) VALUES (?, ?, ?, ?, 'host', ?, ?, NULL, NULL, ?)`,
          )
          .run(
            memberId,
            roomId,
            session.username,
            foldNickname(session.username),
            timestamp,
            timestamp,
            session.account_id,
          );
        this.database
          .prepare(
            `INSERT INTO room_state(
              room_id, revision, mode, media_id, live_path,
              transport_json, host_member_id, updated_at
            ) VALUES (?, 0, 'idle', NULL, ?, NULL, ?, ?)`,
          )
          .run(roomId, livePath, memberId, timestamp);
        this.programService.reconcileRoomBindings(true);
        this.database
          .prepare(
            `INSERT INTO room_device_leases(member_id, session_hash, device_id, acquired_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(memberId, session.id_hash, session.device_id, timestamp);
        this.database
          .prepare("DELETE FROM room_wait_queue WHERE account_id = ?")
          .run(session.account_id);
      })();
    } catch (error) {
      if (error instanceof Error && error.message.includes("rooms.status")) {
        throw conflict("ACTIVE_ROOM_EXISTS", "已有一个活动房间");
      }
      throw error;
    }
    return {
      state: "room",
      roomId,
      memberId,
      nickname: session.username,
      role: "host",
      tookOverSessionHash: null,
    };
  }

  public enterAccountRoom(
    session: AccountSession,
    options: EntryOptions = {},
  ): AccountRoomEntry {
    return this.database
      .transaction(() =>
        this.enterAccountRoomWithinTransaction(session, options),
      )
      .immediate();
  }

  private enterAccountRoomWithinTransaction(
    session: AccountSession,
    options: EntryOptions,
  ): AccountRoomEntry {
    const room = this.database
      .prepare("SELECT id FROM rooms WHERE status = 'active' LIMIT 1")
      .get() as { readonly id: string } | undefined;
    // A delayed confirmation must not replace a lease in a different room.
    if (
      options.expectedRoomId !== undefined &&
      room?.id !== options.expectedRoomId
    )
      throw conflict("ROOM_CHANGED", "放映室已变化，请刷新后重新确认席位");
    if (!room && session.role === "host") throw notFound("当前没有活动房间");
    if (session.role === "viewer") this.expireWaiters();
    if (!room) return this.enqueueWaiting(session, "no-room", null);

    let previous = this.database
      .prepare(
        `SELECT member_id, role, left_at, kicked_at
         FROM room_members WHERE room_id = ? AND account_id = ?
         ORDER BY joined_at DESC LIMIT 1`,
      )
      .get(room.id, session.account_id) as
      | {
          readonly member_id: string;
          readonly role: "host" | "member";
          readonly left_at: number | null;
          readonly kicked_at: number | null;
        }
      | undefined;
    const waiting = this.database
      .prepare(
        "SELECT suppressed_room_id FROM room_wait_queue WHERE account_id = ?",
      )
      .get(session.account_id) as
      | { readonly suppressed_room_id: string | null }
      | undefined;
    if (previous?.kicked_at) {
      return this.enqueueWaiting(session, "removed", room.id, room.id);
    }
    if (previous?.left_at) {
      if (waiting?.suppressed_room_id === room.id) {
        return this.enqueueWaiting(session, "left", room.id, room.id);
      }
      previous = undefined;
    }

    const timestamp = this.now();
    if (previous) {
      const member = previous;
      return this.database
        .transaction((): AccountRoomEntry => {
          // The ownership decision and replacement are one write transaction.
          const lease = getRtcLease(this.database, member.member_id);
          const changedOwner = lease && lease.session_hash !== session.id_hash;
          if (changedOwner && !options.forceTakeover) {
            return {
              state: "taken-over",
              roomId: room.id,
              memberId: member.member_id,
            };
          }
          // Check the old lease before replacing it. A new login cannot
          // implicitly re-arm a broadcast left behind by an expired session.
          let broadcastReset = false;
          if (
            member.role === "host" &&
            (!lease ||
              !isRtcIdentityActive(
                this.database,
                room.id,
                rtcIdentity(lease),
                timestamp,
              ))
          ) {
            const state = this.getRoomState(room.id);
            if (state.mode === "live") {
              this.releaseHostBroadcast(state, timestamp);
              broadcastReset = true;
            }
          }
          const epoch =
            lease && !changedOwner
              ? lease.acquired_at
              : Math.max(timestamp, (lease?.acquired_at ?? 0) + 1);
          this.database
            .prepare(
              `INSERT INTO room_device_leases(member_id, session_hash, device_id, acquired_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(member_id) DO UPDATE SET
               session_hash = excluded.session_hash,
               device_id = excluded.device_id,
               acquired_at = excluded.acquired_at`,
            )
            .run(member.member_id, session.id_hash, session.device_id, epoch);
          this.database
            .prepare(
              "UPDATE room_members SET last_seen_at = ? WHERE member_id = ?",
            )
            .run(timestamp, member.member_id);
          this.database
            .prepare("DELETE FROM room_wait_queue WHERE account_id = ?")
            .run(session.account_id);
          if (lease && changedOwner) {
            if (!broadcastReset)
              this.revokeMediaForTakeover(room.id, member.member_id, timestamp);
            enqueueRtcRevocation(this.database, {
              roomId: room.id,
              memberId: member.member_id,
              identity: rtcIdentity(lease),
              reason: "seat-taken-over",
              timestamp,
            });
          }
          return {
            state: "room",
            roomId: room.id,
            memberId: member.member_id,
            nickname: session.username,
            role: member.role,
            tookOverSessionHash: changedOwner ? lease.session_hash : null,
            ...(broadcastReset && { broadcastReset }),
          };
        })
        .immediate();
    }

    if (session.role === "host") {
      throw forbidden("Host 只能进入自己创建的活动房间");
    }
    // Inside the same IMMEDIATE transaction: reserve at most one free seat per
    // earlier waiter. A slow tab must not block *all* available seats.
    const occupied = this.database
      .prepare(
        `SELECT COUNT(*) AS count FROM room_members
         WHERE room_id = ? AND left_at IS NULL AND kicked_at IS NULL`,
      )
      .get(room.id) as { readonly count: number };
    const available = Math.max(0, SCREENING_CAPACITY - occupied.count);
    const priority = this.database
      .prepare(
        `SELECT account_id FROM room_wait_queue
         WHERE suppressed_room_id IS NULL
         ORDER BY queued_at, account_id LIMIT ?`,
      )
      .all(available) as Array<{ readonly account_id: string }>;
    if (
      priority.length === available &&
      !priority.some((row) => row.account_id === session.account_id)
    ) {
      return this.enqueueWaiting(session, "room-full", room.id);
    }

    const memberId = uuidv7();
    this.database
      .prepare(
        `INSERT INTO room_members(
          member_id, room_id, nickname, nickname_folded, role,
          joined_at, last_seen_at, left_at, kicked_at, account_id
        ) VALUES (?, ?, ?, ?, 'member', ?, ?, NULL, NULL, ?)`,
      )
      .run(
        memberId,
        room.id,
        session.username,
        foldNickname(session.username),
        timestamp,
        timestamp,
        session.account_id,
      );
    this.database
      .prepare(
        `INSERT INTO room_device_leases(member_id, session_hash, device_id, acquired_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(memberId, session.id_hash, session.device_id, timestamp);
    this.database
      .prepare("DELETE FROM room_wait_queue WHERE account_id = ?")
      .run(session.account_id);
    this.waitSeenAt.delete(session.account_id);
    return {
      state: "room",
      roomId: room.id,
      memberId,
      nickname: session.username,
      role: "member",
      tookOverSessionHash: null,
    };
  }

  public getAccountRoomState(session: AccountSession): AccountRoomEntry {
    return this.enterAccountRoom(session, { forceTakeover: false });
  }

  public releaseAccountSession(session: AccountSession) {
    return this.database
      .transaction(() => {
        const lease = this.database
          .prepare(
            `SELECT l.member_id, m.room_id, m.role
         FROM room_device_leases l
         JOIN room_members m ON m.member_id = l.member_id
         WHERE l.session_hash = ?`,
          )
          .get(session.id_hash) as
          | {
              readonly member_id: string;
              readonly room_id: string;
              readonly role: "host" | "member";
            }
          | undefined;
        if (!lease) return;
        const timestamp = this.now();
        const rtcLease = getRtcLease(this.database, lease.member_id);
        this.database
          .prepare("DELETE FROM room_device_leases WHERE member_id = ?")
          .run(lease.member_id);
        if (lease.role === "member") {
          this.database
            .prepare(
              "UPDATE room_members SET left_at = ?, last_seen_at = ? WHERE member_id = ?",
            )
            .run(timestamp, timestamp, lease.member_id);
          this.revokeRealtimeAccess(
            lease.room_id,
            lease.member_id,
            "account-logout",
            timestamp,
            rtcLease ? rtcIdentity(rtcLease) : lease.member_id,
          );
        } else {
          this.releaseHostBroadcast(
            this.getRoomState(lease.room_id),
            timestamp,
          );
          enqueueRtcRevocation(this.database, {
            roomId: lease.room_id,
            memberId: lease.member_id,
            identity: rtcLease ? rtcIdentity(rtcLease) : lease.member_id,
            reason: "account-logout",
            timestamp,
          });
          return lease;
        }
      })
      .immediate();
  }

  public takeoverAccountRoom(
    session: AccountSession,
    expectedRoomId?: string,
  ): AccountRoomEntry {
    return this.enterAccountRoom(session, {
      forceTakeover: true,
      expectedRoomId,
    });
  }

  public getActiveRoomSummary(adminId: string, sessionHash?: string) {
    const room = this.database
      .prepare(
        `SELECT id, created_at FROM rooms
         WHERE status = 'active' AND created_by = ? LIMIT 1`,
      )
      .get(adminId) as
      | { readonly id: string; readonly created_at: number }
      | undefined;
    if (!room) return null;
    const snapshot = this.getSnapshot(room.id);
    const host = snapshot.members.find(
      (member) => member.id === snapshot.hostMemberId,
    );
    const lease =
      host && sessionHash ? getRtcLease(this.database, host.id) : undefined;
    return {
      id: room.id,
      seatStamp:
        lease && lease.session_hash === sessionHash
          ? roomSeatStamp(
              room.id,
              lease.member_id,
              lease.device_id,
              lease.acquired_at,
            )
          : null,
      createdAt: new Date(room.created_at).toISOString(),
      memberCount: snapshot.members.length,
      onlineCount: snapshot.members.filter((member) => member.online).length,
      maxMembers: SCREENING_CAPACITY,
      host: host
        ? { id: host.id, nickname: host.nickname, online: host.online }
        : null,
      mode: snapshot.mode,
      content: snapshot.media
        ? {
            kind: "vod" as const,
            id: snapshot.media.id,
            title: snapshot.media.title,
          }
        : snapshot.mode === "live"
          ? { kind: "live" as const, title: "OBS 直播" }
          : null,
    };
  }

  public authenticate(
    sessionToken: string | undefined,
    expectedRoomId?: string,
  ): RoomIdentity {
    if (!sessionToken) throw unauthorized();
    const row = this.database
      .prepare(
        `SELECT s.id_hash, s.account_id, s.device_id, s.csrf_hash, l.acquired_at,
                s.absolute_expires_at AS expires_at,
                m.room_id, m.member_id, m.nickname, m.role
         FROM account_sessions s
         JOIN room_device_leases l ON l.session_hash = s.id_hash
         JOIN room_members m ON m.member_id = l.member_id
         JOIN rooms r ON r.id = m.room_id
         JOIN accounts a ON a.id = s.account_id
         WHERE s.id_hash = ? AND m.account_id = s.account_id
           AND s.revoked_at IS NULL AND a.enabled = 1
           AND s.idle_expires_at > ? AND s.absolute_expires_at > ?
           AND m.left_at IS NULL
           AND m.kicked_at IS NULL
           AND r.status = 'active'`,
      )
      .get(hashToken(sessionToken), this.now(), this.now()) as
      | (RoomSessionRow & {
          readonly account_id: string;
          readonly device_id: string;
          readonly acquired_at: number;
        })
      | undefined;
    if (!row) throw unauthorized();
    if (expectedRoomId && row.room_id !== expectedRoomId)
      throw forbidden("房间会话不匹配");

    return {
      sessionHash: row.id_hash,
      accountId: row.account_id,
      deviceId: row.device_id,
      acquiredAt: row.acquired_at,
      roomId: row.room_id,
      memberId: row.member_id,
      nickname: row.nickname,
      role: row.role,
      csrfHash: row.csrf_hash,
      expiresAt: row.expires_at,
    };
  }

  public requireCsrf(
    identity: RoomIdentity,
    csrfToken: string | undefined,
  ): void {
    if (!csrfToken || !verifyTokenHash(csrfToken, identity.csrfHash)) {
      throw new AppError(401, "CSRF_INVALID", "CSRF Token 无效");
    }
  }

  public rotateCsrf(identity: RoomIdentity): string {
    const csrfToken = createOpaqueToken();
    const result = this.database
      .prepare(
        "UPDATE account_sessions SET csrf_hash = ? WHERE id_hash = ? AND revoked_at IS NULL",
      )
      .run(hashToken(csrfToken), identity.sessionHash);
    if (result.changes !== 1) throw unauthorized();
    return csrfToken;
  }

  public getSnapshot(roomId: string): RoomSnapshot {
    const room = this.database
      .prepare("SELECT status FROM rooms WHERE id = ?")
      .get(roomId) as { readonly status: "active" | "closed" } | undefined;
    if (!room) throw notFound("房间不存在");
    const state = this.getRoomState(roomId);
    const members = this.database
      .prepare(
        `SELECT member_id, account_id, nickname, role, last_seen_at
         FROM room_members
         WHERE room_id = ? AND left_at IS NULL AND kicked_at IS NULL
         ORDER BY joined_at ASC`,
      )
      .all(roomId) as MemberRow[];
    const media = state.media_id
      ? (this.database
          .prepare(
            "SELECT id, display_name, duration_ms FROM media WHERE id = ?",
          )
          .get(state.media_id) as MediaRow | undefined)
      : undefined;
    const now = this.now();

    return {
      roomId,
      revision: state.revision,
      status: room.status,
      mode: state.mode,
      media: media
        ? {
            id: media.id,
            title: media.display_name,
            durationSec: (media.duration_ms ?? 0) / 1000,
          }
        : null,
      live: state.mode === "live" ? { state: "offline" } : null,
      transport: publicTransport(parseTransport(state.transport_json)),
      hostMemberId: state.host_member_id,
      members: members.map((member) => ({
        id: member.member_id,
        accountId: member.account_id,
        nickname: member.nickname,
        role: member.role,
        online: now - member.last_seen_at <= 60_000,
      })),
      serverNowMs: now,
      capabilities: {
        commandAck: true,
        playbackStatus: true,
        livePipeline: true,
        liveReceiver: true,
        liveMotion: true,
      },
    };
  }

  public applyCommand(
    identity: RoomIdentity,
    request: RoomCommandRequest,
  ): RoomSnapshot {
    if (identity.role !== "host") throw forbidden("只有主持人可以控制节目");
    const now = this.now();
    const effectiveAt = now + 750;

    let result: RoomSnapshot | undefined;
    let advanceQueue: string | undefined;
    this.database.transaction(() => {
      const previous = this.database
        .prepare(
          "SELECT result_json FROM room_commands WHERE room_id = ? AND command_id = ? AND expires_at > ?",
        )
        .get(identity.roomId, request.commandId, now) as
        | { readonly result_json: string }
        | undefined;
      if (previous) {
        result = JSON.parse(previous.result_json) as RoomSnapshot;
        return;
      }

      const state = this.getRoomState(identity.roomId);
      if (state.revision !== request.expectedRevision) {
        throw conflict("REVISION_CONFLICT", "房间状态版本已变化", {
          currentRevision: state.revision,
          snapshot: this.getSnapshot(identity.roomId),
        });
      }

      let next =
        request.command.kind === "activate-queue-item"
          ? this.programService.activateWithinRoomTransaction(
              identity.roomId,
              request.command,
              effectiveAt,
            )
          : applyRoomCommand(this.database, state, request, effectiveAt);
      if (
        request.command.kind === "select-vod" &&
        request.command.departureDecision &&
        state.mode === "vod" &&
        state.program_queue_id &&
        state.current_program_item_id &&
        state.media_id &&
        state.media_id !== next.mediaId
      ) {
        const released = this.programService.departForLibraryWithinTransaction(
          identity.roomId,
          state.program_queue_id,
          state.current_program_item_id,
          state.media_id,
          request.command.departureDecision,
        );
        if (released) advanceQueue = state.program_queue_id;
      }
      if (request.command.kind === "activate-queue-item")
        advanceQueue = request.command.programQueueId;
      // Replaying from the end is a fresh viewing, not an ordinary seek.
      // Keep the first viewing's coverage intact and start a clean checkpoint.
      if (
        request.command.kind === "play" &&
        state.current_program_item_id &&
        state.program_queue_id &&
        state.media_id &&
        next.transport?.positionSec === 0 &&
        (parseTransport(state.transport_json)?.positionSec ?? 0) > 0
      ) {
        next = this.programService.activateWithinRoomTransaction(
          identity.roomId,
          {
            kind: "activate-queue-item",
            programItemId: state.current_program_item_id,
            programQueueId: state.program_queue_id,
            playNow: true,
          },
          effectiveAt,
          { mediaId: state.media_id, rate: next.transport.rate },
        );
      }
      const revision = state.revision + 1;
      if (state.mode === "live" && next.mode !== "live")
        this.stopBroadcast(state, now);
      // A previous release allowed OBS even in idle/VOD and may have left no
      // session ID. Fence the first explicit reuse, never an ongoing live room
      // merely because the API restarted.
      if (
        request.command.kind === "select-live" &&
        state.live_path &&
        this.database
          .prepare(
            `SELECT 1 FROM broadcast_credentials WHERE path = ? AND created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM service_outbox WHERE kind = 'mediamtx.drain-path'
             AND created_at >= ? AND json_extract(payload_json, '$.drainPath') = ?
         )`,
          )
          .get(state.live_path, this.startedAt, this.startedAt, state.live_path)
      )
        this.stopBroadcast(state, now);
      this.database
        .prepare("DELETE FROM room_commands WHERE expires_at <= ?")
        .run(now);
      this.database
        .prepare(
          `UPDATE room_state
           SET revision = ?, mode = ?, media_id = ?, transport_json = ?,
               program_queue_id = ?, current_program_item_id = ?, updated_at = ?
           WHERE room_id = ?`,
        )
        .run(
          revision,
          next.mode,
          next.mediaId,
          next.transport ? JSON.stringify(next.transport) : null,
          next.programQueueId,
          next.programItemId,
          now,
          identity.roomId,
        );
      if (
        request.command.kind === "select-vod" ||
        request.command.kind === "leave-live" ||
        request.command.kind === "restore-vod"
      )
        this.programService.reconcileRoomBindings(true);
      result = {
        ...this.getSnapshot(identity.roomId),
        cause: { commandId: request.commandId, kind: request.command.kind },
      };
      this.database
        .prepare(
          `INSERT INTO room_commands(
            room_id, command_id, result_revision, result_json, expires_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          identity.roomId,
          request.commandId,
          revision,
          JSON.stringify(result),
          now + 10 * 60 * 1000,
        );
    })();

    if (advanceQueue) {
      this.programService.reconcilePrefetch(advanceQueue, identity.accountId);
    }

    if (!result) throw new Error("房间命令未产生结果");
    return result;
  }

  public leave(identity: RoomIdentity): void {
    if (identity.role === "host") {
      throw conflict("HOST_MUST_CLOSE", "主持人请返回控制台或关闭房间");
    }
    const now = this.now();
    this.database.transaction(() => {
      const rtcLease = getRtcLease(this.database, identity.memberId);
      this.database
        .prepare(
          "UPDATE room_members SET left_at = ?, last_seen_at = ? WHERE member_id = ?",
        )
        .run(now, now, identity.memberId);
      this.database
        .prepare("DELETE FROM room_device_leases WHERE member_id = ?")
        .run(identity.memberId);
      this.database
        .prepare(
          `INSERT INTO room_wait_queue(account_id, session_hash, queued_at, suppressed_room_id)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(account_id) DO UPDATE SET
             session_hash = excluded.session_hash,
             queued_at = excluded.queued_at,
             suppressed_room_id = excluded.suppressed_room_id`,
        )
        .run(identity.accountId, identity.sessionHash, now, identity.roomId);
      this.revokeRealtimeAccess(
        identity.roomId,
        identity.memberId,
        "left",
        now,
        rtcLease ? rtcIdentity(rtcLease) : identity.memberId,
      );
    })();
  }

  public kickMember(
    identity: RoomIdentity,
    targetMemberId: string,
    reason?: string,
  ): void {
    if (identity.role !== "host") throw forbidden("只有主持人可以移出成员");
    if (identity.memberId === targetMemberId) {
      throw conflict("CANNOT_KICK_SELF", "主持人不能移出自己");
    }
    const now = this.now();
    this.database.transaction(() => {
      const target = this.database
        .prepare(
          `SELECT member_id FROM room_members
           WHERE member_id = ? AND room_id = ? AND left_at IS NULL AND kicked_at IS NULL`,
        )
        .get(targetMemberId, identity.roomId);
      if (!target) throw notFound("目标成员不存在");
      const rtcLease = getRtcLease(this.database, targetMemberId);

      this.database
        .prepare("UPDATE room_members SET kicked_at = ? WHERE member_id = ?")
        .run(now, targetMemberId);
      this.database
        .prepare("DELETE FROM room_device_leases WHERE member_id = ?")
        .run(targetMemberId);
      const targetAccount = this.database
        .prepare("SELECT account_id FROM room_members WHERE member_id = ?")
        .get(targetMemberId) as
        | { readonly account_id: string | null }
        | undefined;
      if (targetAccount?.account_id) {
        const currentSession = this.database
          .prepare(
            `SELECT id_hash FROM account_sessions
             WHERE account_id = ? AND revoked_at IS NULL
             ORDER BY last_seen_at DESC LIMIT 1`,
          )
          .get(targetAccount.account_id) as
          | { readonly id_hash: string }
          | undefined;
        if (currentSession) {
          this.database
            .prepare(
              `INSERT INTO room_wait_queue(account_id, session_hash, queued_at, suppressed_room_id)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(account_id) DO UPDATE SET
                 session_hash = excluded.session_hash,
                 queued_at = excluded.queued_at,
                 suppressed_room_id = excluded.suppressed_room_id`,
            )
            .run(
              targetAccount.account_id,
              currentSession.id_hash,
              now,
              identity.roomId,
            );
        }
      }
      this.revokeRealtimeAccess(
        identity.roomId,
        targetMemberId,
        reason?.trim() || "kicked",
        now,
        rtcLease ? rtcIdentity(rtcLease) : targetMemberId,
      );
    })();
  }

  private revokeRealtimeAccess(
    roomId: string,
    memberId: string,
    reason: string,
    now: number,
    removedIdentity: string,
  ): void {
    this.database
      .prepare(
        "UPDATE token_jti SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL",
      )
      .run(now, memberId);
    const revocationId = uuidv7();
    const mediaSessionIds = this.database
      .prepare(
        `SELECT mediamtx_session_id FROM media_transport_sessions
         WHERE member_id = ? AND closed_at IS NULL
           AND mediamtx_session_id IS NOT NULL`,
      )
      .all(memberId)
      .map(
        (row) =>
          (row as { readonly mediamtx_session_id: string }).mediamtx_session_id,
      );
    enqueueRtcRevocation(this.database, {
      roomId,
      memberId,
      identity: removedIdentity,
      reason,
      timestamp: now,
    });
    enqueueMediaSessionKicks(this.database, {
      roomId,
      memberId,
      sessionIds: mediaSessionIds,
      dedupeKey: `mediamtx-kick:${revocationId}`,
      timestamp: now,
    });
  }

  public updateRoom(
    adminId: string,
    roomId: string,
    input: UpdateRoomRequest,
  ): { readonly id: string; readonly status: "active" | "closed" } {
    if (!input.close) {
      throw new AppError(400, "CLOSE_REQUIRED", "此接口仅用于关闭房间");
    }
    return this.closeRoom(adminId, roomId);
  }

  public closeActiveRoom(adminId: string): {
    readonly id: string;
    readonly status: "closed";
  } {
    const room = this.database
      .prepare(
        "SELECT id FROM rooms WHERE status = 'active' AND created_by = ? LIMIT 1",
      )
      .get(adminId) as { readonly id: string } | undefined;
    if (!room) throw notFound("当前没有活动房间");
    return this.closeRoom(adminId, room.id) as {
      readonly id: string;
      readonly status: "closed";
    };
  }

  public closeByHost(
    identity: RoomIdentity,
    finalProgress?: PlaybackProgress,
  ): {
    readonly id: string;
    readonly status: "closed";
  } {
    if (identity.role !== "host") throw forbidden("只有主持人可以关闭房间");
    return this.closeRoomInternal(identity.roomId, finalProgress) as {
      readonly id: string;
      readonly status: "closed";
    };
  }

  private closeRoom(
    adminId: string,
    roomId: string,
  ): { readonly id: string; readonly status: "active" | "closed" } {
    const room = this.database
      .prepare("SELECT id FROM rooms WHERE id = ? AND created_by = ?")
      .get(roomId, adminId);
    if (!room) throw notFound("房间不存在");
    return this.closeRoomInternal(roomId);
  }

  private closeRoomInternal(
    roomId: string,
    finalProgress?: PlaybackProgress,
  ): {
    readonly id: string;
    readonly status: "active" | "closed";
  } {
    const now = this.now();
    this.database.transaction(() => {
      const room = this.database
        .prepare("SELECT id, status FROM rooms WHERE id = ?")
        .get(roomId) as
        | { readonly id: string; readonly status: "active" | "closed" }
        | undefined;
      if (!room) throw notFound("房间不存在");
      if (room.status === "active") {
        // A separate WebSocket flush can arrive after the DELETE. Accept a
        // final sample under the same room transaction and revision check.
        if (finalProgress) {
          try {
            this.programService.recordProgress(roomId, {
              ...finalProgress,
              playing: false,
            });
          } catch (error) {
            if (
              !(
                error instanceof AppError &&
                (error.code === "PLAYBACK_PROGRESS_STALE" ||
                  error.code === "NOT_FOUND")
              )
            )
              throw error;
          }
        }
        const members = this.database
          .prepare(
            `SELECT member_id FROM room_members
             WHERE room_id = ? AND left_at IS NULL AND kicked_at IS NULL`,
          )
          .all(roomId) as Array<{ readonly member_id: string }>;
        const removedIdentities = new Map(
          members.map((member) => {
            const lease = getRtcLease(this.database, member.member_id);
            return [
              member.member_id,
              lease ? rtcIdentity(lease) : member.member_id,
            ];
          }),
        );
        const mediaSessionIds = this.database
          .prepare(
            `SELECT mediamtx_session_id FROM media_transport_sessions
             WHERE room_id = ? AND closed_at IS NULL
               AND mediamtx_session_id IS NOT NULL`,
          )
          .all(roomId)
          .map(
            (row) =>
              (row as { readonly mediamtx_session_id: string })
                .mediamtx_session_id,
          );
        this.database
          .prepare(
            "UPDATE rooms SET status = 'closed', closed_at = ? WHERE id = ?",
          )
          .run(now, roomId);
        this.database
          .prepare(
            `UPDATE room_members SET kicked_at = COALESCE(kicked_at, ?), last_seen_at = ?
             WHERE room_id = ? AND left_at IS NULL`,
          )
          .run(now, now, roomId);
        this.database
          .prepare(
            "UPDATE room_sessions SET revoked_at = ? WHERE room_id = ? AND revoked_at IS NULL",
          )
          .run(now, roomId);
        this.database
          .prepare(
            `DELETE FROM room_device_leases
             WHERE member_id IN (SELECT member_id FROM room_members WHERE room_id = ?)`,
          )
          .run(roomId);
        this.database.prepare("DELETE FROM room_wait_queue").run();
        this.database
          .prepare(
            `UPDATE token_jti SET revoked_at = ?
             WHERE revoked_at IS NULL AND (
               room_id = ? OR subject_id IN (
                 SELECT member_id FROM room_members WHERE room_id = ?
               )
             )`,
          )
          .run(now, roomId, roomId);
        this.database
          .prepare(
            `UPDATE room_state
             SET mode = 'idle', media_id = NULL, transport_json = NULL,
                 program_queue_id = NULL, current_program_item_id = NULL,
                 revision = revision + 1, updated_at = ?
             WHERE room_id = ?`,
          )
          .run(now, roomId);
        this.programService.reconcileRoomBindings(true);
        enqueueMediaSessionKicks(this.database, {
          roomId,
          memberId: "all",
          sessionIds: mediaSessionIds,
          dedupeKey: `mediamtx-force-close:${uuidv7()}`,
          obsPath: this.getRoomState(roomId).live_path,
          timestamp: now,
        });
        for (const member of members) {
          enqueueRtcRevocation(this.database, {
            roomId,
            memberId: member.member_id,
            identity: removedIdentities.get(member.member_id)!,
            reason: "room-force-closed",
            timestamp: now,
          });
        }
      }
    })();

    const updated = this.database
      .prepare("SELECT id, status FROM rooms WHERE id = ?")
      .get(roomId) as {
      readonly id: string;
      readonly status: "active" | "closed";
    };
    return updated;
  }

  private expireWaiters(): void {
    const now = this.now();
    const cutoff = now - WAIT_PRIORITY_MS;
    for (const [id, lastSeen] of this.waitSeenAt) {
      if (lastSeen < cutoff) this.waitSeenAt.delete(id);
    }
    // Never remove the suppression marker for a viewer who left or was
    // kicked. Those markers belong to a room, not a connection or session.
    const rows = this.database
      .prepare(
        `SELECT q.account_id, q.queued_at,
                (s.account_id = q.account_id AND s.revoked_at IS NULL
                 AND s.idle_expires_at > ? AND s.absolute_expires_at > ?
                 AND a.enabled = 1 AND a.role = 'viewer') AS valid
         FROM room_wait_queue q
         JOIN account_sessions s ON s.id_hash = q.session_hash
         JOIN accounts a ON a.id = q.account_id
         WHERE q.suppressed_room_id IS NULL`,
      )
      .all(now, now) as Array<{
      account_id: string;
      queued_at: number;
      valid: number;
    }>;
    for (const row of rows) {
      if (
        row.valid &&
        (this.waitSeenAt.get(row.account_id) ?? row.queued_at) >= cutoff
      )
        continue;
      this.database
        .prepare(
          "DELETE FROM room_wait_queue WHERE account_id = ? AND suppressed_room_id IS NULL",
        )
        .run(row.account_id);
      this.waitSeenAt.delete(row.account_id);
    }
  }

  private enqueueWaiting(
    session: AccountSession,
    reason: "no-room" | "room-full" | "left" | "removed",
    roomId: string | null,
    suppressedRoomId: string | null = null,
  ): AccountRoomEntry & { readonly state: "waiting" } {
    const timestamp = this.now();
    this.database
      .prepare(
        `INSERT INTO room_wait_queue(account_id, session_hash, queued_at, suppressed_room_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           session_hash = excluded.session_hash,
           queued_at = CASE
             WHEN room_wait_queue.suppressed_room_id IS excluded.suppressed_room_id
               THEN room_wait_queue.queued_at
             ELSE excluded.queued_at
           END,
           suppressed_room_id = excluded.suppressed_room_id`,
      )
      .run(session.account_id, session.id_hash, timestamp, suppressedRoomId);
    if (!suppressedRoomId) this.waitSeenAt.set(session.account_id, timestamp);
    const queued = this.database
      .prepare(`SELECT queued_at FROM room_wait_queue WHERE account_id = ?`)
      .get(session.account_id) as { readonly queued_at: number };
    const rank = this.database
      .prepare(
        `SELECT COUNT(*) AS count FROM room_wait_queue
         WHERE suppressed_room_id IS NULL
           AND (queued_at < ? OR (queued_at = ? AND account_id <= ?))`,
      )
      .get(queued.queued_at, queued.queued_at, session.account_id) as {
      readonly count: number;
    };
    return {
      state: "waiting",
      reason,
      roomId,
      position: suppressedRoomId ? null : rank.count,
    };
  }

  private releaseHostBroadcast(state: RoomStateRow, timestamp: number): void {
    this.stopBroadcast(state, timestamp);
    if (state.mode !== "live") return;
    this.database
      .prepare(
        `UPDATE room_state SET mode = 'idle', media_id = NULL,
           transport_json = NULL, revision = revision + 1, updated_at = ?
         WHERE room_id = ?`,
      )
      .run(timestamp, state.room_id);
    this.programService.reconcileRoomBindings(true);
  }

  private stopBroadcast(state: RoomStateRow, timestamp: number): void {
    const {
      room_id: roomId,
      host_member_id: memberId,
      live_path: path,
    } = state;
    this.database
      .prepare(
        "UPDATE token_jti SET revoked_at = ? WHERE room_id = ? AND kind = 'media' AND scope IN ('publish', 'read') AND revoked_at IS NULL",
      )
      .run(timestamp, roomId);
    const rows = this.database
      .prepare(
        `SELECT mediamtx_session_id FROM media_transport_sessions
       WHERE room_id = ? AND closed_at IS NULL AND mediamtx_session_id IS NOT NULL
         AND ((path GLOB 'swtab-*' AND length(path) = 70)
              OR path = ?)`,
      )
      .all(roomId, path) as Array<{ mediamtx_session_id: string }>;
    enqueueMediaSessionKicks(this.database, {
      roomId,
      memberId,
      timestamp,
      sessionIds: rows.map((row) => row.mediamtx_session_id),
      obsPath: path,
      dedupeKey: `mediamtx-stop:${uuidv7()}`,
    });
  }

  private revokeMediaForTakeover(
    roomId: string,
    memberId: string,
    timestamp: number,
  ): void {
    this.database
      .prepare(
        "UPDATE token_jti SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL",
      )
      .run(timestamp, memberId);
    const sessionIds = this.database
      .prepare(
        `SELECT mediamtx_session_id FROM media_transport_sessions
         WHERE member_id = ? AND closed_at IS NULL
           AND mediamtx_session_id IS NOT NULL`,
      )
      .all(memberId)
      .map(
        (row) =>
          (row as { readonly mediamtx_session_id: string }).mediamtx_session_id,
      );
    enqueueMediaSessionKicks(this.database, {
      roomId,
      memberId,
      sessionIds,
      dedupeKey: `mediamtx-takeover:${uuidv7()}`,
      timestamp,
    });
  }

  public touch(identity: RoomIdentity): void {
    this.database
      .prepare("UPDATE room_members SET last_seen_at = ? WHERE member_id = ?")
      .run(this.now(), identity.memberId);
  }

  private getRoomState(roomId: string): RoomStateRow {
    const state = this.database
      .prepare("SELECT * FROM room_state WHERE room_id = ?")
      .get(roomId) as RoomStateRow | undefined;
    if (!state) throw notFound("房间状态不存在");
    return state;
  }
}

function foldNickname(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase();
}

// A suspended program is not an active room binding. Keep only the exact
// activation receipt with its paused anchor, never on the wire.
type StoredTransport = TransportAnchor & { resumeHistoryId?: string };

function parseTransport(value: string | null): StoredTransport | null {
  return value ? (JSON.parse(value) as StoredTransport) : null;
}

function publicTransport(
  anchor: StoredTransport | null,
): TransportAnchor | null {
  if (!anchor) return null;
  const { state, positionSec, rate, anchoredAtServerMs } = anchor;
  return { state, positionSec, rate, anchoredAtServerMs };
}

function applyRoomCommand(
  database: AppDatabase,
  state: RoomStateRow,
  request: RoomCommandRequest,
  effectiveAt: number,
): {
  readonly mode: "idle" | "vod" | "live";
  readonly mediaId: string | null;
  readonly transport: StoredTransport | null;
  readonly programQueueId: string | null;
  readonly programItemId: string | null;
} {
  const command = request.command;
  if (command.kind === "activate-queue-item") {
    throw new Error("节目单切换命令必须由 ProgramService 处理");
  }
  if (command.kind === "select-vod") {
    const media = database
      .prepare(
        "SELECT id FROM media WHERE id = ? AND state IN ('compatible', 'published') AND trashed_at IS NULL",
      )
      .get(command.mediaId);
    if (!media) throw notFound("影片不存在或尚未就绪");
    return {
      mode: "vod",
      mediaId: command.mediaId,
      transport: {
        state: command.playNow === true ? "playing" : "paused",
        positionSec: 0,
        rate: 1,
        anchoredAtServerMs: effectiveAt,
      },
      programQueueId: null,
      programItemId: null,
    };
  }
  if (command.kind === "select-live") {
    if (state.mode === "live")
      throw conflict("INVALID_ROOM_MODE", "房间已在直播模式");
    const previous = parseTransport(state.transport_json);
    // Don't bridge watch ranges across the live interval, even if the last
    // progress sample before switching was playing.
    const suspended =
      state.mode === "vod" && previous && state.current_program_item_id
        ? (database
            .prepare(
              `UPDATE program_play_history SET last_playing = 0
               WHERE room_id = ? AND queue_id = ? AND program_item_id = ?
                 AND media_id = ? AND departed_at IS NULL AND completed_at IS NULL
                 AND completion_kind IS NULL RETURNING id`,
            )
            .get(
              state.room_id,
              state.program_queue_id,
              state.current_program_item_id,
              state.media_id,
            ) as { id: string } | undefined)
        : undefined;
    return {
      mode: "live",
      mediaId: state.media_id,
      transport: previous
        ? {
            ...previous,
            state: "paused",
            positionSec: Math.min(
              projectPosition(previous, effectiveAt),
              mediaEnd(database, state.media_id),
            ),
            anchoredAtServerMs: effectiveAt,
            ...(suspended && { resumeHistoryId: suspended.id }),
          }
        : null,
      programQueueId: null,
      programItemId: null,
    };
  }
  if (command.kind === "leave-live") {
    if (state.mode !== "live")
      throw conflict("INVALID_ROOM_MODE", "当前不是直播模式");
    return {
      mode: "idle",
      mediaId: null,
      transport: null,
      programQueueId: null,
      programItemId: null,
    };
  }
  if (command.kind === "restore-vod") {
    if (!state.media_id)
      throw conflict("NO_PREVIOUS_VOD", "没有可恢复的服务器影片");
    const media = database
      .prepare(
        "SELECT id FROM media WHERE id = ? AND state IN ('compatible', 'published') AND trashed_at IS NULL",
      )
      .get(state.media_id);
    if (!media) throw notFound("上一条影片已不可用");
    const stored = parseTransport(state.transport_json);
    const previous = publicTransport(stored);
    const program =
      state.mode === "live" && stored?.resumeHistoryId
        ? (database
            .prepare(
              `SELECT h.queue_id, h.program_item_id FROM program_play_history h
               JOIN program_queues q ON q.id = h.queue_id AND q.state = 'active'
               JOIN program_queue_items i ON i.queue_id = q.id
                 AND i.id = h.program_item_id AND i.media_id = h.media_id
                 AND i.playback_state = 'current' AND i.preparation_state = 'ready'
               WHERE h.id = ? AND h.room_id = ? AND h.media_id = ?
                 AND h.departed_at IS NULL AND h.completed_at IS NULL
                 AND h.completion_kind IS NULL`,
            )
            .get(stored.resumeHistoryId, state.room_id, state.media_id) as
            | { queue_id: string; program_item_id: string }
            | undefined)
        : undefined;
    return {
      mode: "vod",
      mediaId: state.media_id,
      transport: previous
        ? {
            ...previous,
            state: "paused",
            positionSec: Math.min(
              previous.positionSec,
              mediaEnd(database, state.media_id),
            ),
            anchoredAtServerMs: effectiveAt,
          }
        : {
            state: "paused",
            positionSec: 0,
            rate: 1,
            anchoredAtServerMs: effectiveAt,
          },
      programQueueId: program?.queue_id ?? null,
      programItemId: program?.program_item_id ?? null,
    };
  }
  if (state.mode !== "vod") {
    throw conflict("INVALID_ROOM_MODE", "当前不是点播模式");
  }

  const current = parseTransport(state.transport_json);
  if (!current) throw conflict("NO_TRANSPORT", "当前没有可控制的播放状态");
  const end = mediaEnd(database, state.media_id);
  const projected = Math.min(end, projectPosition(current, effectiveAt));

  switch (command.kind) {
    case "play":
      return {
        mode: "vod",
        mediaId: state.media_id,
        transport: {
          ...current,
          state: "playing",
          positionSec:
            current.state === "paused" && projected >= end - 0.01
              ? 0
              : projected,
          anchoredAtServerMs: effectiveAt,
        },
        programQueueId: state.program_queue_id,
        programItemId: state.current_program_item_id,
      };
    case "pause":
      return {
        mode: "vod",
        mediaId: state.media_id,
        transport: {
          ...current,
          state: "paused",
          positionSec: projected,
          anchoredAtServerMs: effectiveAt,
        },
        programQueueId: state.program_queue_id,
        programItemId: state.current_program_item_id,
      };
    case "seek": {
      const positionSec = Math.min(command.positionSec, end);
      return {
        mode: "vod",
        mediaId: state.media_id,
        transport: {
          ...current,
          state: positionSec >= end - 0.01 ? "paused" : current.state,
          positionSec,
          anchoredAtServerMs: effectiveAt,
        },
        programQueueId: state.program_queue_id,
        programItemId: state.current_program_item_id,
      };
    }
    case "set-rate":
      return {
        mode: "vod",
        mediaId: state.media_id,
        transport: {
          ...current,
          positionSec: projected,
          rate: command.rate,
          anchoredAtServerMs: effectiveAt,
        },
        programQueueId: state.program_queue_id,
        programItemId: state.current_program_item_id,
      };
  }
}

function mediaEnd(database: AppDatabase, mediaId: string | null): number {
  if (!mediaId) return Infinity;
  const row = database
    .prepare("SELECT duration_ms FROM media WHERE id = ?")
    .get(mediaId) as { duration_ms: number | null } | undefined;
  return row?.duration_ms && row.duration_ms > 0
    ? row.duration_ms / 1000
    : Infinity;
}

function projectPosition(anchor: TransportAnchor, atMs: number): number {
  if (anchor.state === "paused" || atMs <= anchor.anchoredAtServerMs)
    return anchor.positionSec;
  return (
    anchor.positionSec +
    ((atMs - anchor.anchoredAtServerMs) / 1000) * anchor.rate
  );
}
