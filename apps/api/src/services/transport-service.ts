import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { TextEncoder } from "node:util";

import { jwtVerify, SignJWT } from "jose";
import {
  AccessToken,
  RoomServiceClient,
  TrackSource,
  WebhookReceiver,
  type WebhookEvent,
} from "livekit-server-sdk";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import type { liveStatusSchema } from "@simplewatch/contracts";

import type { AppDatabase } from "../database.js";
import { AppError, conflict, forbidden, unauthorized } from "../errors.js";
import { createOpaqueToken, hashToken } from "../security.js";
import { enqueueMediaSessionKicks } from "./media-session-outbox.js";
import type { AccountSession } from "./auth-service.js";
import type { RoomIdentity } from "./room-service.js";
import {
  getRtcLease,
  isRtcIdentityActive,
  rtcIdentity,
} from "./rtc-identity.js";

interface TransportOptions {
  readonly mediaJwtSecret: string;
  readonly obsCredentialEncryptionKey: string;
  readonly mediaOrigin: string;
  readonly livekitApiKey: string;
  readonly livekitApiSecret: string;
  readonly livekitUrl: string;
  readonly livekitInternalUrl?: string;
  readonly mediamtxControlUrl: string;
  readonly now?: () => number;
}

const draining = `EXISTS (
  SELECT 1 FROM service_outbox o WHERE o.kind = 'mediamtx.drain-path'
    AND o.state IN ('pending','leased','failed')
    AND json_extract(o.payload_json, '$.drainPath') = s.live_path
)`;

const mediaClaimsSchema = z.object({
  roomId: z.string().uuid(),
  sub: z.string().uuid(),
  action: z.enum(["read", "publish"]),
  path: z.string().min(1),
  jti: z.string().min(1),
  seat: z.string().optional(),
});

export class TransportService {
  // One API process, one active room. Reserve before signing; only this grant
  // may bind a new session until that session appears in the path list.
  private tabAdmission: {
    path: string;
    jtiHash: string;
    replaceAfter: number;
    until: number;
    sessionId?: string;
  } | null = null;
  private readonly now: () => number;
  private readonly mediaKey: Uint8Array;
  private readonly obsEncryptionKey: Buffer;
  private readonly webhookReceiver: WebhookReceiver;
  private readonly voiceAdmin?: RoomServiceClient;
  private readonly liveMetricSamples = new Map<string, SourceMetricSample>();
  private readonly liveRequests = new Map<string, Promise<LiveStatus>>();
  // One active room. This is an observation, not authority: a stale path can
  // never match another room, lease epoch or live revision.
  private selectedTabPath: string | null = null;
  private metricsRequest: Promise<{ text: string; atMs: number }> | null = null;
  private metricsCache: { text: string; atMs: number } | null = null;

  public constructor(
    private readonly database: AppDatabase,
    private readonly options: TransportOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.mediaKey = new TextEncoder().encode(options.mediaJwtSecret);
    this.obsEncryptionKey = createHash("sha256")
      .update(options.obsCredentialEncryptionKey)
      .digest();
    if (options.livekitInternalUrl)
      this.voiceAdmin = new RoomServiceClient(
        options.livekitInternalUrl,
        options.livekitApiKey,
        options.livekitApiSecret,
        { requestTimeout: 3 },
      );
    this.webhookReceiver = new WebhookReceiver(
      options.livekitApiKey,
      options.livekitApiSecret,
    );
  }

  public async receiveLivekitWebhook(
    body: string,
    authorization?: string,
  ): Promise<WebhookEvent> {
    try {
      return await this.webhookReceiver.receive(body, authorization);
    } catch {
      throw unauthorized("LiveKit webhook 签名无效");
    }
  }

  // Call only after enqueuing the exact identity. Fast-path the disconnect,
  // but never block logout or fail a webhook when LiveKit is unavailable.
  public async removeVoiceParticipant(channel: string, identity: string) {
    if (!this.voiceAdmin) return true;
    const name = `voice:${channel}`;
    try {
      await this.voiceAdmin.removeParticipant(name, identity);
      return true;
    } catch {
      // A tab may have disconnected itself or the worker already removed it.
      // If absence cannot be confirmed, withhold the successor's ticket and
      // leave the durable outbox and reconciliation to retry the removal.
      try {
        const participants = await this.voiceAdmin.listParticipants(name);
        return !participants.some(
          (participant) => participant.identity === identity,
        );
      } catch {
        return false;
      }
    }
  }

  public async signVoiceCredential(
    session: AccountSession,
    channel: string,
    identity: string,
  ) {
    const name = `voice:${channel}`;
    if (this.voiceAdmin) {
      // Override the five-seat server default for this channel alone. Never
      // recreate or delete an occupied room to change its capacity.
      try {
        const room = await this.voiceAdmin.createRoom({
          name,
          maxParticipants: 6,
        });
        if (room.name !== name || room.maxParticipants !== 6)
          throw new Error("Unexpected voice capacity");
      } catch {
        throw new AppError(
          503,
          "VOICE_UNAVAILABLE",
          "语音频道暂不可用，请稍后重试",
        );
      }
    }
    const accountId = session.account_id;
    const token = new AccessToken(
      this.options.livekitApiKey,
      this.options.livekitApiSecret,
      {
        identity,
        name: session.username,
        ttl: "30s",
        metadata: JSON.stringify({
          version: 3,
          memberId: accountId,
          accountId,
        }),
      },
    );
    token.addGrant({
      room: name,
      roomJoin: true,
      canSubscribe: true,
      canPublish: true,
      canPublishData: false,
      // The same voice channel for every account. Video and data remain off.
      canPublishSources: [
        TrackSource.MICROPHONE,
        TrackSource.SCREEN_SHARE_AUDIO,
      ],
    });
    return {
      purpose: "voice" as const,
      url: this.options.livekitUrl,
      token: await token.toJwt(),
      identity,
      memberId: accountId,
      accountId,
      expiresAt: new Date(this.now() + 30_000).toISOString(),
    };
  }

  public async issueCredential(identity: RoomIdentity, purpose: "whep") {
    this.requireActiveMember(identity.roomId, identity.memberId);
    const lease = getRtcLease(this.database, identity.memberId);
    if (
      !lease ||
      lease.session_hash !== identity.sessionHash ||
      lease.device_id !== identity.deviceId
    )
      throw unauthorized();
    const leaseIdentity = rtcIdentity(lease);
    if (
      !isRtcIdentityActive(
        this.database,
        identity.roomId,
        leaseIdentity,
        this.now(),
      )
    )
      throw unauthorized();
    const seat = this.tabSeat(identity.roomId);
    if (!seat) {
      if (this.isDraining(identity.roomId))
        throw conflict("LIVE_DRAINING", "上一场推流正在断开，请稍后重试");
      throw forbidden("直播尚未开启");
    }
    const path = await this.readerPath(identity.roomId, leaseIdentity);
    return this.issueMediaToken(
      identity,
      "read",
      path,
      5 * 60_000,
      purpose,
      undefined,
      { livePath: seat.path, leaseIdentity },
    );
  }

  private isDraining(roomId: string) {
    return Boolean(
      this.database
        .prepare(
          `SELECT 1 FROM room_state s WHERE s.room_id = ? AND s.mode = 'live' AND ${draining}`,
        )
        .get(roomId),
    );
  }

  // A normal cookie rotation changes the session hash, not the device lease.
  // Bind the admission token to both; established streams survive only the former.
  private tabSeat(roomId: string) {
    const state = this.database
      .prepare(
        `SELECT s.revision, s.host_member_id, m.account_id
       FROM room_state s JOIN room_members m ON m.member_id = s.host_member_id
       WHERE s.room_id = ? AND m.room_id = s.room_id AND s.mode = 'live' AND m.role = 'host'
         AND NOT ${draining}`,
      )
      .get(roomId) as
      | { revision: number; host_member_id: string; account_id: string }
      | undefined;
    if (!state?.host_member_id) return null;
    const lease = getRtcLease(this.database, state.host_member_id);
    if (
      !lease ||
      !isRtcIdentityActive(
        this.database,
        roomId,
        rtcIdentity(lease),
        this.now(),
      )
    )
      return null;
    const path =
      "swtab-" +
      hashToken(JSON.stringify([roomId, state.revision, rtcIdentity(lease)]));
    return { path, lease, state };
  }

  public async issueTabCredential(identity: RoomIdentity, revision: number) {
    const current = () => {
      const seat = this.tabSeat(identity.roomId);
      if (
        identity.role !== "host" ||
        !seat ||
        seat.state.host_member_id !== identity.memberId ||
        seat.state.account_id !== identity.accountId ||
        seat.lease.session_hash !== identity.sessionHash ||
        seat.lease.device_id !== identity.deviceId
      )
        throw forbidden("当前主持席位或直播状态已失效");
      if (seat.state.revision !== revision)
        throw conflict("REVISION_CONFLICT", "直播版本已变化，请重新选择节目");
      return seat;
    };
    const seat = current();
    const status = await this.getLiveStatus(identity.roomId);
    if (status.state !== "offline" || status.sourceType)
      throw conflict("PUBLISH_BUSY", "已有直播来源或无法确认来源状态");
    if (current().path !== seat.path) throw forbidden("主持席位已变化");
    const prior = this.tabAdmission;
    if (prior?.path === seat.path && prior.replaceAfter > this.now()) {
      // A share can be stopped before the first status poll. Only let a
      // confirmed absence bypass the short connection reservation.
      if (
        !prior.sessionId ||
        !(await this.sessionEnded(prior.sessionId)) ||
        this.tabAdmission !== prior ||
        current().path !== seat.path
      )
        throw conflict("PUBLISH_BUSY", "已有网页正在连接，请稍后重试");
    }
    const jti = createOpaqueToken(24);
    const now = this.now();
    const grantMs = 60_000;
    const reservation = {
      path: seat.path,
      jtiHash: hashToken(jti),
      // Another tab can replace a stalled grant after 10s. Until replaced,
      // a slow WHIP negotiation still holds a valid grant for its full TTL.
      replaceAfter: now + 10_000,
      until: now + grantMs,
    };
    this.tabAdmission = reservation;
    try {
      const { url, token } = await this.issueMediaToken(
        identity,
        "publish",
        seat.path,
        grantMs,
        "whip",
        jti,
      );
      if (this.tabAdmission !== reservation || current().path !== seat.path)
        throw forbidden("网页直播授权已失效");
      return { url, token };
    } catch (error) {
      if (this.tabAdmission === reservation) this.tabAdmission = null;
      throw error;
    }
  }

  private async sessionEnded(id: string): Promise<boolean> {
    try {
      const response = await fetch(
        new URL("/v3/webrtcsessions/list", this.options.mediamtxControlUrl),
        { signal: AbortSignal.timeout(1500) },
      );
      if (!response.ok) return false;
      const list = (await response.json()) as {
        itemCount?: number;
        items?: { id?: string }[];
      };
      return (
        Array.isArray(list.items) &&
        list.items.length === list.itemCount &&
        list.items.every(
          (entry) => typeof entry.id === "string" && entry.id !== id,
        )
      );
    } catch {
      return false;
    }
  }

  private async readerPath(roomId: string, leaseIdentity: string) {
    const obs = this.getLivePath(roomId);
    const seat = this.tabSeat(roomId);
    if (!seat) throw forbidden("直播尚未开启或上一场仍在清理");
    // A WHIP grant can precede the first session row. Don't route readers
    // straight to OBS while that tab is still negotiating.
    const connecting =
      this.tabAdmission?.path === seat.path &&
      this.tabAdmission.until > this.now();
    if (
      !connecting &&
      !this.database
        .prepare(
          "SELECT 1 FROM media_transport_sessions WHERE room_id = ? AND path = ? AND action = 'publish' AND closed_at IS NULL LIMIT 1",
        )
        .get(roomId, seat.path)
    )
      return obs;
    const status = await this.getLiveStatus(roomId);
    if (
      this.tabSeat(roomId)?.path !== seat.path ||
      !isRtcIdentityActive(this.database, roomId, leaseIdentity, this.now())
    )
      throw forbidden("当前直播场次或观看席位已失效");
    // Status reads can race a tab capture ending or an OBS hand-off. There
    // is no grant to issue until we can verify an actual on-air publisher.
    if (status.state !== "online")
      throw conflict("LIVE_SOURCE_PENDING", "等待直播信号恢复");
    return status.sourceType === "tab" ? seat.path : obs;
  }

  public getStablePublishCredential(identity: RoomIdentity) {
    if (identity.role !== "host") throw forbidden("只有主持人可以推流");
    this.requireActiveMember(identity.roomId, identity.memberId);
    const credential = this.getOrCreateStablePublishCredential();
    const path = this.getLivePath(identity.roomId);
    if (path !== credential.path) {
      this.database
        .prepare(
          "UPDATE room_state SET live_path = ?, updated_at = ? WHERE room_id = ?",
        )
        .run(credential.path, this.now(), identity.roomId);
    }
    return {
      purpose: "whip" as const,
      url: `${this.options.mediaOrigin}/program/${credential.path}/whip`,
      token: credential.token,
      path: credential.path,
      // 长期配置不自动过期，只能由管理员明确轮换。
      expiresAt: "9999-12-31T23:59:59.999Z",
    };
  }

  public getStablePublishPath(): string {
    return this.getOrCreateStablePublishCredential().path;
  }

  public rotateStablePublishCredential(): {
    readonly url: string;
    readonly token: string;
    readonly path: string;
    readonly expiresAt: string;
  } {
    const previous = this.getOrCreateStablePublishCredential();
    const path = createOpaqueToken(24);
    const token = createOpaqueToken(32);
    const now = this.now();
    const sessionIds = this.database
      .prepare(
        `SELECT mediamtx_session_id FROM media_transport_sessions
         WHERE path = ? AND closed_at IS NULL
           AND mediamtx_session_id IS NOT NULL`,
      )
      .all(previous.path)
      .map(
        (row) => (row as { mediamtx_session_id: string }).mediamtx_session_id,
      );
    this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE broadcast_credentials
           SET path = ?, token_ciphertext = ?, token_hash = ?, rotated_at = ?
           WHERE id = 1`,
        )
        .run(path, this.encrypt(token), hashToken(token), now);
      this.database
        .prepare(
          "UPDATE room_state SET live_path = ?, updated_at = ? WHERE live_path = ?",
        )
        .run(path, now, previous.path);
      enqueueMediaSessionKicks(this.database, {
        roomId: "rotation",
        memberId: "publisher",
        obsPath: previous.path,
        sessionIds,
        dedupeKey: `mediamtx-rotate:${uuidv7()}`,
        timestamp: now,
      });
    })();
    return {
      url: `${this.options.mediaOrigin}/program/${path}/whip`,
      token,
      path,
      expiresAt: "9999-12-31T23:59:59.999Z",
    };
  }

  public async getLiveStatus(roomId: string): Promise<LiveStatus> {
    const path = this.getLivePath(roomId);
    const tab = this.tabSeat(roomId)?.path;
    const offline = (): LiveStatus => ({
      state: "offline",
      ...(this.isDraining(roomId) ? { draining: true } : {}),
      ...liveTracks([]),
      ...unknownSourceQuality(),
      checkedAt: new Date(this.now()).toISOString(),
    });
    if (!tab) return offline();
    const key = path + ":" + tab;
    // Share the whole in-flight observation. A slow metrics response must not
    // restore a baseline after another poll has already reported a disconnect.
    const pending = this.liveRequests.get(key);
    if (pending) return pending;
    const request = this.readLiveStatus(path, roomId, tab).then((status) => {
      if (
        this.tabSeat(roomId)?.path !== tab ||
        this.getLivePath(roomId) !== path
      )
        return offline();
      this.selectedTabPath =
        status.sourceType === "tab" && status.state === "online" ? tab : null;
      return status;
    });
    this.liveRequests.set(key, request);
    try {
      return await request;
    } finally {
      this.liveRequests.delete(key);
    }
  }

  private async readLiveStatus(
    obs: string,
    roomId: string,
    tab?: string,
  ): Promise<LiveStatus> {
    let path = obs;
    const checkedAt = new Date(this.now()).toISOString();
    try {
      const { items } = await this.getLivePaths();
      if (!Array.isArray(items)) throw new Error("Invalid MediaMTX path list");
      const active = (name: string) =>
        items.find((entry): entry is LivePath => {
          const candidate = entry as LivePath | null;
          return (
            candidate?.name === name &&
            !!candidate.source &&
            candidate.available !== false &&
            (candidate.online ?? candidate.available ?? candidate.ready) ===
              true
          );
        });
      let item = active(obs);
      let tracks = liveTracks(item?.tracks2 ?? item?.tracks ?? []);
      let obsRejected = false;
      if (tab && this.tabSeat(roomId)?.path === tab) {
        const admission =
          this.tabAdmission?.path === tab ? this.tabAdmission : null;
        const candidate = active(tab);
        // A visible path is not necessarily playable. Check the same track
        // contract as WHEP before retiring a working or connecting tab.
        if (
          item &&
          !playableTracks(tracks, true) &&
          (candidate || (admission && admission.until > this.now()))
        ) {
          this.liveMetricSamples.delete(obs);
          obsRejected = true;
          item = undefined;
        }
        // Do not depend on the host tab being foregrounded or even responsive.
        // Also invalidate grants that are still connecting when OBS takes over.
        if (item && admission) {
          this.tabAdmission = null;
          if (admission.sessionId)
            this.checkOrPreemptTabPublisher(
              roomId,
              tab,
              admission.sessionId,
              true,
            );
        }
        const source = candidate?.source as { id?: unknown } | undefined;
        if (candidate) {
          if (
            typeof source?.id === "string" &&
            this.checkOrPreemptTabPublisher(roomId, tab, source.id, !!item)
          ) {
            if (admission?.sessionId === source.id) this.tabAdmission = null;
            path = tab;
            item = candidate;
            tracks = liveTracks(item.tracks2 ?? item.tracks ?? []);
          } else if (!item) {
            // Never issue a competing grant until an unrecognised or retired
            // publisher has actually disappeared from MediaMTX.
            return {
              state: "offline",
              sourceType: "tab",
              ...liveTracks([]),
              ...unknownSourceQuality(),
              checkedAt,
            };
          }
        }
      }
      const source = obsRejected
        ? { sourceType: "tab" as const, obsRejected: true }
        : tab && item
          ? { sourceType: path === tab ? ("tab" as const) : ("obs" as const) }
          : {};
      const online = item?.online ?? item?.available ?? item?.ready;
      if (online !== true || item?.available === false || !item?.source) {
        this.liveMetricSamples.delete(path);
        return {
          state: "offline",
          ...source,
          ...liveTracks([]),
          ...unknownSourceQuality(),
          checkedAt,
        };
      }
      if (!playableTracks(tracks, path === obs)) {
        this.liveMetricSamples.delete(path);
        return {
          state: "offline",
          ...source,
          ...tracks,
          ...unknownSourceQuality(),
          checkedAt,
        };
      }
      const quality = await this.getSourceQuality(path, item.source).catch(
        () => {
          this.liveMetricSamples.delete(path);
          return unknownSourceQuality();
        },
      );
      return { state: "online", ...source, ...tracks, ...quality, checkedAt };
    } catch {
      this.liveMetricSamples.delete(path);
      return {
        state: "unknown",
        ...liveTracks([]),
        ...unknownSourceQuality(),
        checkedAt,
      };
    }
  }

  private checkOrPreemptTabPublisher(
    roomId: string,
    path: string,
    sessionId: string,
    obsOnline: boolean,
  ): boolean {
    const dedupeKey = "mediamtx-tab-preempt:" + sessionId;
    const row = this.database
      .prepare(
        `SELECT member_id FROM media_transport_sessions WHERE room_id = ? AND path = ? AND action = 'publish'
         AND mediamtx_session_id = ? AND closed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM service_outbox WHERE dedupe_key = ?)`,
      )
      .get(roomId, path, sessionId, dedupeKey) as
      | { member_id: string }
      | undefined;
    if (!row) return false;
    if (!obsOnline) return true;
    enqueueMediaSessionKicks(this.database, {
      roomId,
      memberId: row.member_id,
      sessionIds: [sessionId],
      dedupeKey,
      timestamp: this.now(),
    });
    return false;
  }

  private async getLivePaths(): Promise<{ items?: unknown[] }> {
    // getLiveStatus already coalesces within a single live revision. Never
    // share a previous broadcast's in-flight path response across rooms.
    const response = await fetch(
      new URL("/v3/paths/list", this.options.mediamtxControlUrl),
      { signal: AbortSignal.timeout(1500) },
    );
    if (!response.ok) throw new Error(`MediaMTX HTTP ${response.status}`);
    return (await response.json()) as { items?: unknown[] };
  }

  private async getMetrics(
    refresh: boolean,
  ): Promise<{ text: string; atMs: number }> {
    if (this.metricsRequest) return this.metricsRequest;
    const age = this.metricsCache ? this.now() - this.metricsCache.atMs : -1;
    if (!refresh && this.metricsCache && age >= 0 && age < 2_000)
      return this.metricsCache;
    const request = this.fetchMetrics();
    this.metricsRequest = request;
    try {
      this.metricsCache = await request;
      return this.metricsCache;
    } finally {
      this.metricsRequest = null;
    }
  }

  private async fetchMetrics(): Promise<{ text: string; atMs: number }> {
    const metricsUrl = new URL(this.options.mediamtxControlUrl);
    // Native uses 19997/19998, Compose uses 9997/9998.
    metricsUrl.port = metricsUrl.port === "19997" ? "19998" : "9998";
    metricsUrl.pathname = "/metrics";
    metricsUrl.search = "";
    const response = await fetch(metricsUrl, {
      // Optional diagnostics must not hold up WHEP startup during a stall.
      signal: AbortSignal.timeout(250),
    });
    if (!response.ok) throw new Error(`MediaMTX metrics ${response.status}`);
    return { text: await response.text(), atMs: this.now() };
  }

  private async getSourceQuality(
    path: string,
    source: unknown,
  ): Promise<SourceQuality> {
    // v1.18.2 exposes the actual publisher at paths[].source.id; path alone can
    // include an old publisher and every reader. Missing identity is unknown.
    const publisher = source as { type?: unknown; id?: unknown };
    if (
      publisher?.type !== "webRTCSession" ||
      typeof publisher.id !== "string" ||
      !publisher.id
    ) {
      this.liveMetricSamples.delete(path);
      return unknownSourceQuality();
    }
    const previous = this.liveMetricSamples.get(path);
    const metrics = await this.getMetrics(
      previous?.publisherId !== publisher.id,
    );
    if (
      previous?.publisherId === publisher.id &&
      metrics.atMs === previous.atMs
    )
      return previous.quality;

    const current = {
      publisherId: publisher.id,
      atMs: metrics.atMs,
      bytes: publisherMetric(
        metrics.text,
        "webrtc_sessions_inbound_bytes",
        path,
        publisher.id,
      ),
      packets: publisherMetric(
        metrics.text,
        "webrtc_sessions_inbound_rtp_packets",
        path,
        publisher.id,
      ),
      lost: publisherMetric(
        metrics.text,
        "webrtc_sessions_inbound_rtp_packets_lost",
        path,
        publisher.id,
      ),
    };
    let quality = unknownSourceQuality();
    if (
      previous &&
      previous.publisherId === current.publisherId &&
      current.atMs > previous.atMs &&
      current.atMs - previous.atMs <= 15_000 &&
      current.bytes !== null &&
      current.packets !== null &&
      current.lost !== null &&
      previous.bytes !== null &&
      previous.packets !== null &&
      previous.lost !== null
    ) {
      const elapsedSeconds = (current.atMs - previous.atMs) / 1000;
      const bytesDelta = current.bytes - previous.bytes;
      const packetsDelta = current.packets - previous.packets;
      const lostDelta = current.lost - previous.lost;
      if (bytesDelta >= 0 && packetsDelta >= 0 && lostDelta >= 0) {
        const denominator = packetsDelta + lostDelta;
        const loss = denominator > 0 ? (lostDelta / denominator) * 100 : null;
        quality = {
          sourceBitrateMbps: (bytesDelta * 8) / elapsedSeconds / 1_000_000,
          sourcePacketLossPercent: loss,
          sourceHealth:
            loss === null
              ? "unknown"
              : loss > 3
                ? "poor"
                : loss > 1
                  ? "degraded"
                  : bytesDelta > 0
                    ? "good"
                    : "unknown",
        };
      }
    }
    if (
      this.liveMetricSamples.size >= 128 &&
      !this.liveMetricSamples.has(path)
    ) {
      const first = this.liveMetricSamples.keys().next().value;
      if (first !== undefined) this.liveMetricSamples.delete(first);
    }
    this.liveMetricSamples.set(path, { ...current, quality });
    return quality;
  }

  public async authorizeMedia(input: {
    readonly token?: string | undefined;
    readonly action: string;
    readonly path: string;
    readonly id?: string | undefined;
  }): Promise<void> {
    if (!input.token) throw unauthorized("缺少媒体凭据");
    if (input.action === "publish" && !input.token.includes(".")) {
      this.authorizeStablePublisher(input);
      return;
    }
    let payload: z.infer<typeof mediaClaimsSchema>;
    try {
      const verified = await jwtVerify(input.token, this.mediaKey, {
        issuer: "simplewatch",
        audience: "mediamtx",
        currentDate: new Date(this.now()),
      });
      payload = mediaClaimsSchema.parse(verified.payload);
    } catch {
      throw unauthorized("媒体凭据无效或已过期");
    }
    const { roomId, sub: memberId, action, path, jti } = payload;
    if (action !== input.action || path !== input.path) {
      throw forbidden("媒体 action/path 与凭据不匹配");
    }
    // Never call MediaMTX's path API from its own authentication callback:
    // the path manager is waiting on this answer. Issuance and polling perform
    // discovery; here only recheck the selected source and current ownership.
    if (action === "read") {
      const tab = this.tabSeat(roomId)?.path;
      if (!tab) throw forbidden("直播已结束或上一场仍在清理");
      const lease = getRtcLease(this.database, memberId);
      if (
        !lease ||
        payload.seat !== hashToken(rtcIdentity(lease)) ||
        !isRtcIdentityActive(
          this.database,
          roomId,
          rtcIdentity(lease),
          this.now(),
        )
      )
        throw forbidden("观看席位已失效");
      const selected =
        tab && tab === this.selectedTabPath ? tab : this.getLivePath(roomId);
      if (path !== selected) throw forbidden("直播来源已变化，请重新连接");
    }
    this.requireActiveMember(roomId, memberId);
    const tokenRow = this.database
      .prepare(
        `SELECT revoked_at FROM token_jti
         WHERE jti_hash = ? AND kind = 'media' AND expires_at > ?
           AND room_id = ? AND scope = ? AND subject_id = ?`,
      )
      .get(hashToken(jti), this.now(), roomId, action, memberId) as
      | { readonly revoked_at: number | null }
      | undefined;
    if (!tokenRow || tokenRow.revoked_at !== null)
      throw forbidden("媒体凭据已撤销");

    if (action === "publish") {
      const seat = this.tabSeat(roomId);
      if (
        !seat ||
        path !== seat.path ||
        memberId !== seat.lease.member_id ||
        payload.seat !== hashToken(seat.lease.session_hash)
      )
        throw forbidden("网页直播席位已失效");
      // MediaMTX may first authorize without an ID. A positive admission is
      // bound to one WebRTC session, even after that session has been closed.
      const used = this.database
        .prepare(
          "SELECT mediamtx_session_id, closed_at FROM media_transport_sessions WHERE jti_hash = ? AND action = 'publish' LIMIT 1",
        )
        .get(hashToken(jti)) as
        | { mediamtx_session_id: string; closed_at: number | null }
        | undefined;
      if (
        used &&
        (used.mediamtx_session_id !== input.id || used.closed_at !== null)
      )
        throw forbidden("网页直播凭据已使用");
      if (!used) {
        const admission = this.tabAdmission;
        if (
          !admission ||
          admission.path !== path ||
          admission.jtiHash !== hashToken(jti)
        )
          throw forbidden("网页直播授权已被替代");
        if (input.id) {
          admission.sessionId = input.id;
          admission.until = this.now() + 30_000;
          admission.replaceAfter = admission.until;
        }
      }
    }

    if (input.id) {
      const exists = this.database
        .prepare(
          "SELECT 1 FROM media_transport_sessions WHERE jti_hash = ? AND mediamtx_session_id = ? AND closed_at IS NULL",
        )
        .get(hashToken(jti), input.id);
      if (!exists) {
        this.database
          .prepare(
            `INSERT INTO media_transport_sessions(
              id, room_id, member_id, jti_hash, mediamtx_session_id,
              action, path, connected_at, closed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            uuidv7(),
            roomId,
            memberId,
            hashToken(jti),
            input.id,
            action,
            path,
            this.now(),
          );
      }
    }
  }

  private async issueMediaToken(
    identity: RoomIdentity,
    action: "read" | "publish",
    path: string,
    ttlMs: number,
    purpose: "whep" | "whip",
    jti = createOpaqueToken(24),
    readerSeat?: { livePath: string; leaseIdentity: string },
  ) {
    const expiresAt = this.now() + ttlMs;
    const token = await new SignJWT({
      roomId: identity.roomId,
      action,
      path,
      seat: hashToken(readerSeat?.leaseIdentity ?? identity.sessionHash),
    })
      .setProtectedHeader({ alg: "HS256", kid: "local-v1", typ: "JWT" })
      .setIssuer("simplewatch")
      .setAudience("mediamtx")
      .setSubject(identity.memberId)
      .setJti(jti)
      .setIssuedAt(Math.floor(this.now() / 1000))
      .setExpirationTime(Math.floor(expiresAt / 1000))
      .sign(this.mediaKey);
    if (action === "read") {
      this.requireActiveMember(identity.roomId, identity.memberId);
      if (
        !readerSeat ||
        this.tabSeat(identity.roomId)?.path !== readerSeat.livePath
      )
        throw forbidden("直播场次已变化，请重新连接");
      // A takeover retains memberId but replaces the device lease. Check the
      // original lease after both async steps and before recording a fresh JTI.
      if (
        !isRtcIdentityActive(
          this.database,
          identity.roomId,
          readerSeat.leaseIdentity,
          this.now(),
        )
      )
        throw forbidden("观看席位已失效");
    }
    this.database
      .prepare(
        `INSERT INTO token_jti(
          jti_hash, kind, subject_id, expires_at, revoked_at, room_id, scope
        ) VALUES (?, 'media', ?, ?, NULL, ?, ?)`,
      )
      .run(
        hashToken(jti),
        identity.memberId,
        expiresAt,
        identity.roomId,
        action,
      );
    return {
      purpose,
      url: `${this.options.mediaOrigin}/program/${path}/${purpose}`,
      token,
      path,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private getLivePath(roomId: string): string {
    const state = this.database
      .prepare("SELECT live_path FROM room_state WHERE room_id = ?")
      .get(roomId) as { readonly live_path: string | null } | undefined;
    if (!state?.live_path) throw forbidden("房间直播路径不可用");
    return state.live_path;
  }

  private requireActiveMember(roomId: string, memberId: string): void {
    const row = this.database
      .prepare(
        `SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room_id
         WHERE m.room_id = ? AND m.member_id = ? AND r.status = 'active'
           AND m.left_at IS NULL AND m.kicked_at IS NULL`,
      )
      .get(roomId, memberId);
    if (!row) throw forbidden("房间成员状态无效");
  }

  private getOrCreateStablePublishCredential(): {
    readonly path: string;
    readonly token: string;
  } {
    const row = this.database
      .prepare(
        "SELECT path, token_ciphertext FROM broadcast_credentials WHERE id = 1",
      )
      .get() as { path: string; token_ciphertext: string } | undefined;
    if (row)
      return { path: row.path, token: this.decrypt(row.token_ciphertext) };
    const path = createOpaqueToken(24);
    const token = createOpaqueToken(32);
    const now = this.now();
    this.database
      .prepare(
        `INSERT INTO broadcast_credentials(
          id, path, token_ciphertext, token_hash, created_at, rotated_at
        ) VALUES (1, ?, ?, ?, ?, ?)`,
      )
      .run(path, this.encrypt(token), hashToken(token), now, now);
    return { path, token };
  }

  private authorizeStablePublisher(input: {
    readonly token?: string | undefined;
    readonly path: string;
    readonly id?: string | undefined;
  }): void {
    const row = this.database
      .prepare(
        "SELECT path, token_hash FROM broadcast_credentials WHERE id = 1",
      )
      .get() as { path: string; token_hash: string } | undefined;
    if (!row || row.path !== input.path || !input.token) {
      throw unauthorized("OBS 推流配置无效");
    }
    const expected = Buffer.from(row.token_hash);
    const provided = Buffer.from(hashToken(input.token));
    if (
      expected.length !== provided.length ||
      !timingSafeEqual(expected, provided)
    )
      throw unauthorized("OBS 推流码无效");
    const active = this.database
      .prepare(
        `SELECT r.id AS room_id, s.host_member_id
         FROM rooms r JOIN room_state s ON s.room_id = r.id
         WHERE r.status = 'active' AND s.live_path = ? LIMIT 1`,
      )
      .get(input.path) as
      | { room_id: string; host_member_id: string }
      | undefined;
    // The stable key identifies OBS, not a permanent right to publish.
    // Reuse the live-mode, host and current device lease checks on every WHIP auth.
    if (!active || !this.tabSeat(active.room_id))
      throw forbidden("主持人尚未开启直播，暂不接受推流");
    if (!input.id) return;
    const key = hashToken(input.token);
    const exists = this.database
      .prepare(
        "SELECT 1 FROM media_transport_sessions WHERE jti_hash = ? AND mediamtx_session_id = ? AND closed_at IS NULL",
      )
      .get(key, input.id);
    if (!exists) {
      this.database
        .prepare(
          `INSERT INTO media_transport_sessions(
            id, room_id, member_id, jti_hash, mediamtx_session_id,
            action, path, connected_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, 'publish', ?, ?, NULL)`,
        )
        .run(
          uuidv7(),
          active.room_id,
          active.host_member_id,
          key,
          input.id,
          input.path,
          this.now(),
        );
    }
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.obsEncryptionKey, iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }

  private decrypt(value: string): string {
    const payload = Buffer.from(value, "base64url");
    const iv = payload.subarray(0, 12);
    const tag = payload.subarray(12, 28);
    const body = payload.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", this.obsEncryptionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  }
}

interface LivePath {
  readonly name: string;
  readonly source?: unknown;
  readonly available?: boolean;
  readonly online?: boolean;
  readonly tracks2?: unknown[];
  // Deprecated fields retained for older MediaMTX control API responses.
  readonly ready?: boolean;
  readonly tracks?: unknown[];
}

type LiveStatus = z.infer<typeof liveStatusSchema>;

function playableTracks(
  tracks: ReturnType<typeof liveTracks>,
  obs: boolean,
): boolean {
  // An explicit mono feed cannot be repaired by the receive SDP. Keep
  // legacy publishers without channel metadata distinct from known mono.
  return (
    (tracks.videoCodec === "H264" || (obs && tracks.videoCodec === "H265")) &&
    tracks.audioCodec === "Opus" &&
    tracks.videoTrackCount === 1 &&
    tracks.audioTrackCount === 1 &&
    (tracks.audioChannelCount === undefined || tracks.audioChannelCount === 2)
  );
}

function liveTracks(tracks: unknown[]) {
  const video: string[] = [];
  const audio: string[] = [];
  let channels: number | undefined;
  for (const track of tracks) {
    const entry = track as {
      codec?: unknown;
      codecProps?: { channelCount?: unknown };
    } | null;
    const name = typeof track === "string" ? track : entry?.codec;
    if (typeof name !== "string") continue;
    const codec = name.toUpperCase();
    if (["H264", "H265", "VP8", "VP9", "AV1"].includes(codec)) {
      video.push(codec);
    } else if (codec === "OPUS") {
      audio.push("Opus");
      const count = entry?.codecProps?.channelCount;
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0)
        channels = count;
    } else if (["G711", "G722"].includes(codec)) {
      audio.push(codec);
    }
  }
  const videoCodec = video.includes("H264") ? "H264" : video[0];
  const audioCodec = audio.includes("Opus") ? "Opus" : audio[0];
  return {
    hasVideo: video.length > 0,
    hasAudio: audio.length > 0,
    videoTrackCount: video.length,
    audioTrackCount: audio.length,
    ...(videoCodec && { videoCodec }),
    ...(audioCodec && { audioCodec }),
    // A declared layout does not prove that the two channels differ.
    ...(audio.length === 1 &&
      channels !== undefined && { audioChannelCount: channels }),
  };
}

interface SourceQuality {
  readonly sourceBitrateMbps: number | null;
  readonly sourcePacketLossPercent: number | null;
  readonly sourceHealth: "good" | "degraded" | "poor" | "unknown";
}

interface SourceMetricSample {
  readonly publisherId: string;
  readonly atMs: number;
  readonly bytes: number | null;
  readonly packets: number | null;
  readonly lost: number | null;
  readonly quality: SourceQuality;
}

function unknownSourceQuality(): SourceQuality {
  return {
    sourceBitrateMbps: null,
    sourcePacketLossPercent: null,
    sourceHealth: "unknown",
  };
}

function publisherMetric(
  text: string,
  metric: string,
  path: string,
  publisherId: string,
): number | null {
  let result: number | null = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${metric}{`)) continue;
    const end = line.indexOf("}");
    if (end < 0) continue;
    const labels = new Map(
      Array.from(
        line
          .slice(metric.length + 1, end)
          .matchAll(/(?:^|,)\s*(\w+)="((?:[^"\\]|\\.)*)"/g),
        (match) => [match[1], match[2]],
      ),
    );
    if (
      labels.get("path") !== path ||
      labels.get("id") !== publisherId ||
      labels.get("state") !== "publish"
    )
      continue;
    const raw = line
      .slice(end + 1)
      .trim()
      .split(/\s+/)[0];
    const value = Number(raw);
    if (!raw || !Number.isSafeInteger(value) || value < 0 || result !== null)
      return null;
    result = value;
  }
  return result;
}
