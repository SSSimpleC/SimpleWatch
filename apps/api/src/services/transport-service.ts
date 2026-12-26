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
  TrackSource,
  WebhookReceiver,
  type WebhookEvent,
} from "livekit-server-sdk";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import type { liveStatusSchema } from "@simplewatch/contracts";

import type { AppDatabase } from "../database.js";
import { forbidden, unauthorized } from "../errors.js";
import { createOpaqueToken, hashToken } from "../security.js";
import { enqueueMediaSessionKicks } from "./media-session-outbox.js";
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
  readonly mediamtxControlUrl: string;
  readonly now?: () => number;
}

const mediaClaimsSchema = z.object({
  roomId: z.string().uuid(),
  sub: z.string().uuid(),
  action: z.enum(["read", "publish"]),
  path: z.string().min(1),
  jti: z.string().min(1),
});

export class TransportService {
  private readonly now: () => number;
  private readonly mediaKey: Uint8Array;
  private readonly obsEncryptionKey: Buffer;
  private readonly webhookReceiver: WebhookReceiver;
  private readonly liveMetricSamples = new Map<string, SourceMetricSample>();
  private readonly liveRequests = new Map<string, Promise<LiveStatus>>();
  private pathsRequest: Promise<{ items?: unknown[] }> | null = null;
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

  public async issueCredential(
    identity: RoomIdentity,
    purpose: "voice" | "whep",
  ) {
    this.requireActiveMember(identity.roomId, identity.memberId);
    if (purpose === "voice") {
      const lease = getRtcLease(this.database, identity.memberId);
      if (
        !lease ||
        lease.session_hash !== identity.sessionHash ||
        lease.device_id !== identity.deviceId
      )
        throw unauthorized();
      const voiceIdentity = rtcIdentity(lease);
      if (
        !isRtcIdentityActive(
          this.database,
          identity.roomId,
          voiceIdentity,
          this.now(),
        )
      ) {
        throw unauthorized();
      }
      const token = new AccessToken(
        this.options.livekitApiKey,
        this.options.livekitApiSecret,
        {
          identity: voiceIdentity,
          name: identity.nickname,
          ttl: "2m",
          metadata: JSON.stringify({
            version: 2,
            roomId: identity.roomId,
            memberId: identity.memberId,
            accountId: identity.accountId,
          }),
        },
      );
      token.addGrant({
        room: `voice:${identity.roomId}`,
        roomJoin: true,
        canSubscribe: true,
        canPublish: true,
        canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE],
      });
      return {
        purpose,
        url: this.options.livekitUrl,
        token: await token.toJwt(),
        identity: voiceIdentity,
        memberId: identity.memberId,
        accountId: identity.accountId,
        expiresAt: new Date(this.now() + 2 * 60_000).toISOString(),
      };
    }

    const path = this.getLivePath(identity.roomId);
    return this.issueMediaToken(identity, "read", path, 5 * 60_000, purpose);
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
         WHERE action = 'publish' AND path = ? AND closed_at IS NULL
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
    // Share the whole in-flight observation. A slow metrics response must not
    // restore a baseline after another poll has already reported a disconnect.
    const pending = this.liveRequests.get(path);
    if (pending) return pending;
    const request = this.readLiveStatus(path);
    this.liveRequests.set(path, request);
    try {
      return await request;
    } finally {
      this.liveRequests.delete(path);
    }
  }

  private async readLiveStatus(path: string): Promise<LiveStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      const { items } = await this.getLivePaths();
      if (!Array.isArray(items)) throw new Error("Invalid MediaMTX path list");
      const item = items.find(
        (entry): entry is LivePath => (entry as LivePath | null)?.name === path,
      );
      const online = item?.online ?? item?.available ?? item?.ready;
      if (online !== true || item?.available === false || !item?.source) {
        this.liveMetricSamples.delete(path);
        return {
          state: "offline",
          ...liveTracks([]),
          ...unknownSourceQuality(),
          checkedAt,
        };
      }
      const tracks = liveTracks(item.tracks2 ?? item.tracks ?? []);
      // An explicit mono feed cannot be repaired by the receive SDP. Keep
      // legacy publishers without channel metadata distinct from known mono.
      if (
        tracks.videoCodec !== "H264" ||
        tracks.audioCodec !== "Opus" ||
        tracks.videoTrackCount !== 1 ||
        tracks.audioTrackCount !== 1 ||
        (tracks.audioChannelCount !== undefined &&
          tracks.audioChannelCount !== 2)
      ) {
        this.liveMetricSamples.delete(path);
        return {
          state: "offline",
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
      return { state: "online", ...tracks, ...quality, checkedAt };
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

  private async getLivePaths(): Promise<{ items?: unknown[] }> {
    if (this.pathsRequest) return this.pathsRequest;
    const request = (async () => {
      const response = await fetch(
        new URL("/v3/paths/list", this.options.mediamtxControlUrl),
        { signal: AbortSignal.timeout(1500) },
      );
      if (!response.ok) throw new Error(`MediaMTX HTTP ${response.status}`);
      return (await response.json()) as { items?: unknown[] };
    })();
    this.pathsRequest = request;
    try {
      return await request;
    } finally {
      this.pathsRequest = null;
    }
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
    if (input.action === "publish") {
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
    this.requireActiveMember(roomId, memberId);
    const tokenRow = this.database
      .prepare(
        `SELECT revoked_at FROM token_jti
         WHERE jti_hash = ? AND kind = 'media' AND expires_at > ?
           AND room_id = ? AND scope = ?`,
      )
      .get(hashToken(jti), this.now(), roomId, action) as
      | { readonly revoked_at: number | null }
      | undefined;
    if (!tokenRow || tokenRow.revoked_at !== null)
      throw forbidden("媒体凭据已撤销");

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
    action: "read",
    path: string,
    ttlMs: number,
    purpose: "whep",
  ) {
    const jti = createOpaqueToken(24);
    const expiresAt = this.now() + ttlMs;
    const token = await new SignJWT({
      roomId: identity.roomId,
      action,
      path,
    })
      .setProtectedHeader({ alg: "HS256", kid: "local-v1", typ: "JWT" })
      .setIssuer("simplewatch")
      .setAudience("mediamtx")
      .setSubject(identity.memberId)
      .setJti(jti)
      .setIssuedAt(Math.floor(this.now() / 1000))
      .setExpirationTime(Math.floor(expiresAt / 1000))
      .sign(this.mediaKey);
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
    if (!active) throw forbidden("放映室未开放，暂不接受推流");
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
