import { z } from "./schema.js";

import {
  activateProgramQueueItemCommandSchema,
  departureDecisionSchema,
} from "./program.js";

export * from "./edge.js";
export * from "./program.js";

// One Host and five friends. This is a screening policy, independent of RTC.
export const SCREENING_CAPACITY = 6 as const;

export const roomModeSchema = z.enum(["idle", "vod", "live"]);
export type RoomMode = z.infer<typeof roomModeSchema>;

export const participantRoleSchema = z.enum(["admin", "host", "member"]);
export type ParticipantRole = z.infer<typeof participantRoleSchema>;

export const roomIdSchema = z.string().uuid();
export const participantIdSchema = z.string().uuid();

export const playbackRateSchema = z.number().min(0.5).max(2);

export const playbackAnchorSchema = z.object({
  mediaId: z.string().uuid().nullable(),
  paused: z.boolean(),
  positionSeconds: z.number().nonnegative(),
  rate: playbackRateSchema,
  effectiveAtMs: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
});
export type PlaybackAnchor = z.infer<typeof playbackAnchorSchema>;

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().min(1),
    details: z.unknown().optional(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export const authLoginRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
});

export const accountRoleSchema = z.enum(["host", "viewer"]);

export const accountRoomEntrySchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("admin"),
  }),
  z.object({
    state: z.literal("room"),
    roomId: roomIdSchema,
    memberId: participantIdSchema,
    nickname: z.string(),
    role: z.enum(["host", "member"]),
    tookOver: z.boolean(),
  }),
  z.object({
    state: z.literal("waiting"),
    reason: z.enum(["no-room", "room-full", "left", "removed"]),
    roomId: roomIdSchema.nullable(),
    position: z.number().int().positive().nullable(),
  }),
  z.object({
    state: z.literal("taken-over"),
    roomId: roomIdSchema,
    memberId: participantIdSchema,
  }),
]);
export type AccountRoomEntry = z.infer<typeof accountRoomEntrySchema>;

export const updateRoomRequestSchema = z
  .object({
    close: z.boolean().optional(),
  })
  .refine((value) => value.close === true, {
    message: "必须指定 close",
  });
export type UpdateRoomRequest = z.infer<typeof updateRoomRequestSchema>;

export const kickMemberRequestSchema = z.object({
  reason: z.string().trim().max(200).optional(),
});

export const uploadAuthorizeRequestSchema = z.object({
  filename: z.string().min(1).max(255),
  bytes: z
    .number()
    .int()
    .positive()
    .max(50 * 1024 * 1024 * 1024),
  // 浏览器并不总会为 MKV、M2TS 等文件提供准确 MIME；真实格式由
  // Worker 中的 ffprobe 判断，不能在 HTTP 层把它误杀。
  mime: z.string().trim().min(1).max(255),
});
export type UploadAuthorizeRequest = z.infer<
  typeof uploadAuthorizeRequestSchema
>;

export const mediaStateSchema = z.enum([
  "scanning",
  "compatible",
  "incompatible",
  "failed",
  "published",
]);

export const mediaSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  state: mediaStateSchema,
  bytes: z.number().int().nonnegative(),
  mime: z.string().nullable(),
  compatibilityReasons: z.array(z.string()),
  durationMs: z.number().int().nonnegative().nullable(),
  video: z.object({
    codec: z.enum(["h264", "hevc"]).nullable(),
    playbackSupport: z.enum(["broad", "device-dependent", "unsupported"]),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    fps: z.number().nonnegative().nullable(),
    pixelFormat: z.string().nullable(),
  }),
  audio: z.object({
    codec: z.string().nullable(),
    channels: z.number().int().positive().nullable(),
    sampleRate: z.number().int().positive().nullable(),
  }),
  createdAt: z.iso.datetime(),
  subtitles: z.array(
    z.object({
      id: z.string().uuid(),
      language: z.string(),
      label: z.string(),
      format: z.literal("webvtt"),
    }),
  ),
});

export const subtitleUploadRequestSchema = z.object({
  language: z.string().trim().min(2).max(35),
  label: z.string().trim().min(1).max(80),
  content: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});

export const uploadStateSchema = z.enum([
  "authorized",
  "uploading",
  "received",
  "scanning",
  "compatible",
  "incompatible",
  "failed",
  "published",
  "cancelled",
]);

export const workerResultSchema = z.object({
  compatible: z.boolean(),
  probe: z.record(z.string(), z.unknown()),
  reasons: z.array(z.string()),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().nullable(),
  finalPath: z.string().min(1),
});

export const transportAnchorSchema = z.object({
  state: z.enum(["playing", "paused"]),
  positionSec: z.number().nonnegative(),
  rate: playbackRateSchema,
  anchoredAtServerMs: z.number().int().nonnegative(),
});
export type TransportAnchor = z.infer<typeof transportAnchorSchema>;

export const roomMemberSchema = z.object({
  id: participantIdSchema,
  accountId: z.string().uuid().nullable(),
  nickname: z.string().min(1).max(24),
  role: z.enum(["host", "member"]),
  online: z.boolean(),
});

export const liveStatusSchema = z.object({
  state: z.enum(["offline", "online", "unknown"]),
  draining: z.boolean().optional(),
  sourceType: z.enum(["obs", "tab"]).optional(),
  obsRejected: z.boolean().optional(),
  hasVideo: z.boolean(),
  hasAudio: z.boolean(),
  videoTrackCount: z.number().int().nonnegative(),
  audioTrackCount: z.number().int().nonnegative(),
  videoCodec: z.string().optional(),
  audioCodec: z.string().optional(),
  audioChannelCount: z.number().int().positive().optional(),
  sourceBitrateMbps: z.number().nonnegative().nullable(),
  sourcePacketLossPercent: z.number().min(0).max(100).nullable(),
  sourceHealth: z.enum(["good", "degraded", "poor", "unknown"]),
  checkedAt: z.iso.datetime(),
});

export const activeRoomSummarySchema = z
  .object({
    id: roomIdSchema,
    seatStamp: z.string().length(64).nullable().optional(),
    createdAt: z.iso.datetime(),
    memberCount: z.number().int().min(1).max(SCREENING_CAPACITY),
    onlineCount: z.number().int().min(0).max(SCREENING_CAPACITY),
    maxMembers: z.literal(SCREENING_CAPACITY),
    host: z
      .object({
        id: participantIdSchema,
        nickname: z.string().min(1).max(24),
        online: z.boolean(),
      })
      .nullable(),
    mode: roomModeSchema,
    content: z
      .object({
        kind: z.enum(["vod", "live"]),
        id: z.string().uuid().optional(),
        title: z.string(),
      })
      .nullable(),
    live: liveStatusSchema,
  })
  .nullable();

export const roomSnapshotSchema = z.object({
  roomId: roomIdSchema,
  revision: z.number().int().nonnegative(),
  status: z.enum(["active", "closed"]),
  mode: roomModeSchema,
  media: z
    .object({
      id: z.string().uuid(),
      title: z.string(),
      durationSec: z.number().nonnegative(),
    })
    .nullable(),
  live: z
    .object({ state: z.enum(["offline", "connecting", "online"]) })
    .nullable(),
  transport: transportAnchorSchema.nullable(),
  hostMemberId: participantIdSchema,
  members: z.array(roomMemberSchema).max(SCREENING_CAPACITY),
  serverNowMs: z.number().int().nonnegative(),
  capabilities: z
    .object({
      commandAck: z.boolean(),
      playbackStatus: z.boolean(),
      livePipeline: z.boolean().optional(),
      liveReceiver: z.boolean().optional(),
      liveMotion: z.boolean().optional(),
    })
    .optional(),
  cause: z
    .object({
      commandId: z.string().uuid(),
      kind: z.enum([
        "select-vod",
        "select-live",
        "leave-live",
        "restore-vod",
        "play",
        "pause",
        "seek",
        "set-rate",
        "activate-queue-item",
      ]),
    })
    .optional(),
});
export type RoomSnapshot = z.infer<typeof roomSnapshotSchema>;

export const roomCommandAppliedSchema = z.object({
  commandId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  snapshot: roomSnapshotSchema,
  currentSnapshot: roomSnapshotSchema,
});
export type RoomCommandApplied = z.infer<typeof roomCommandAppliedSchema>;

// Strict, bounded observations only: never accept client identity, paths or free text.
const livePlaybackFrameSchema = z.strictObject({
  rtp: z.number().int().min(0).max(0xffff_ffff),
  atMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

const livePipelineFields = {
  receivedFps: z.number().min(0).max(1000).nullable().optional(),
  minimumBufferMs: z.number().min(0).max(60_000).nullable().optional(),
};

const livePlaybackStats = z.strictObject({
  bitrateMbps: z.number().min(0).max(1000).nullable(),
  audioKbps: z.number().min(0).max(2000).nullable(),
  jitterBufferMs: z.number().min(0).max(60_000).nullable(),
  packetLossPercent: z.number().min(0).max(100).nullable(),
  // New freezes in the sample window, not the lifetime counter.
  freezes: z.number().int().min(0).max(1000).nullable(),
  decodedFps: z.number().min(0).max(1000).nullable(),
  frames: z.array(livePlaybackFrameSchema).min(1).max(24).optional(),
  clockRttMs: z.number().min(0).max(1000).optional(),
});

function pairedFrameTiming({
  frames,
  clockRttMs,
}: z.infer<typeof livePlaybackStats>) {
  return (frames === undefined) === (clockRttMs === undefined);
}

const livePlaybackStatsSchema = livePlaybackStats
  .extend(livePipelineFields)
  .refine(pairedFrameTiming);

const playbackReportSchema = z.strictObject({
  mode: z.enum(["vod", "live"]),
  mediaId: z.string().uuid().nullable().optional(),
  state: z.enum([
    "waiting-metadata",
    "user-action-required",
    "seeking",
    "buffering",
    "playing",
    "paused",
    "reconnecting",
    "error",
  ]),
  positionSec: z.number().min(0).max(31_536_000).nullable(),
  targetSec: z.number().min(0).max(31_536_000).nullable().optional(),
  revision: z.number().int().nonnegative(),
  readyState: z.number().int().min(0).max(4).nullable().optional(),
  videoFrames: z.number().int().nonnegative().nullable().optional(),
  fps: z.number().min(0).max(1000).nullable().optional(),
});
// A bounded hint for the Host, never a codec list, browser fingerprint or SDP.
const liveReceiverSchema = z.enum([
  "hevc-listed",
  "hevc-unlisted",
  "unknown",
  "hevc-decoding",
  "hevc-failed",
]);
// Rounded compositor intervals only. The complete diagnostics, frame history,
// RTP/arrival deltas and sender identifiers stay out of this new field.
const liveMotionSchema = z
  .strictObject({
    seconds: z.number().int().min(6).max(30),
    medianMs: z.number().int().min(1).max(1200),
    p99Ms: z.number().int().min(1).max(1200),
    doubles: z.number().int().min(0).max(4800),
    longGaps: z.number().int().min(0).max(4800),
  })
  .refine((m) => m.medianMs <= m.p99Ms && m.doubles + m.longGaps <= 4800);

export const playbackStatusSchema = playbackReportSchema
  .extend({
    liveStats: livePlaybackStatsSchema.optional(),
    liveReceiver: liveReceiverSchema.optional(),
    liveMotion: liveMotionSchema.optional(),
  })
  .refine(
    ({ mode, state, liveStats, liveReceiver, liveMotion }) =>
      (liveMotion === undefined ||
        (state === "playing" && mode === "live" && liveStats !== undefined)) &&
      (mode === "live" ||
        (liveStats === undefined && liveReceiver === undefined)),
  );
export type PlaybackStatus = z.infer<typeof playbackStatusSchema>;

export const playbackStatusSummarySchema = z.object({
  reports: z
    .array(
      z
        .object({
          memberId: participantIdSchema,
          nickname: z.string().min(1).max(24),
          receivedAtMs: z.number().int().nonnegative(),
          report: playbackReportSchema,
          liveStats: livePlaybackStats.refine(pairedFrameTiming).optional(),
          livePipeline: z.strictObject(livePipelineFields).optional(),
          liveReceiver: liveReceiverSchema.optional(),
          liveMotion: liveMotionSchema.optional(),
        })
        .refine(
          ({ report, liveStats, livePipeline, liveReceiver, liveMotion }) =>
            (liveMotion === undefined ||
              (report.state === "playing" && liveStats !== undefined)) &&
            (livePipeline === undefined || liveStats !== undefined) &&
            (report.mode === "live" ||
              (liveStats === undefined && liveReceiver === undefined)),
        ),
    )
    .max(SCREENING_CAPACITY),
  serverNowMs: z.number().int().nonnegative(),
});
export type PlaybackStatusSummary = z.infer<typeof playbackStatusSummarySchema>;

export const roomSignalSchema = z.strictObject({
  memberId: participantIdSchema,
  quality: z.enum(["good", "fair", "poor", "unknown"]),
});
export type RoomSignal = z.infer<typeof roomSignalSchema>;

export const roomCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("select-vod"),
    mediaId: z.string().uuid(),
    playNow: z.boolean().optional(),
    // Old controllers omit this; leave their non-destructive incomplete
    // checkpoint behavior intact. A new host asks before leaving an episode.
    departureDecision: z
      .union([z.literal("prompt"), departureDecisionSchema])
      .optional(),
  }),
  z.object({ kind: z.literal("select-live") }),
  z.object({ kind: z.literal("leave-live") }),
  z.object({ kind: z.literal("restore-vod") }),
  z.object({ kind: z.literal("play") }),
  z.object({ kind: z.literal("pause") }),
  z.object({ kind: z.literal("seek"), positionSec: z.number().nonnegative() }),
  z.object({ kind: z.literal("set-rate"), rate: playbackRateSchema }),
  activateProgramQueueItemCommandSchema,
]);

export const roomCommandRequestSchema = z.object({
  commandId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  effectiveAtServerMs: z.number().int().nonnegative(),
  command: roomCommandSchema,
});
export type RoomCommandRequest = z.infer<typeof roomCommandRequestSchema>;

export const envelopeSchema = <T extends z.ZodType>(payload: T) =>
  z.object({
    v: z.literal(1),
    type: z.string().min(1),
    id: z.string().uuid(),
    roomId: roomIdSchema,
    sentAtMs: z.number().int().nonnegative(),
    replyTo: z.string().uuid().optional(),
    payload,
  });
