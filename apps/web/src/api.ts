import type { SCREENING_CAPACITY } from "@simplewatch/contracts";

export class ApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (
    init.body !== undefined &&
    init.body !== null &&
    !headers.has("content-type")
  )
    headers.set("content-type", "application/json");
  const send = () =>
    fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  // Login, rotation and logout can all change the same HttpOnly cookie.
  // Record ordering before fetch: JS cannot reject a late Set-Cookie header.
  const response = /^\/api\/v1\/auth\/(login|logout|session)$/.test(path)
    ? await orderedSessionResponse(send, init.signal)
    : await send();
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    const code = payload?.error?.code ?? "HTTP_ERROR";
    throw new ApiError(
      response.status,
      code,
      code === "CSRF_INVALID"
        ? "登录状态已更新，请刷新页面后重新确认操作。"
        : (payload?.error?.message ?? `请求失败（${response.status}）`),
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function orderedSessionResponse(
  send: () => Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  let started = false;
  try {
    const locks = globalThis.navigator?.locks;
    if (locks?.request) {
      return await locks.request(
        "simplewatch.account-cookie.v1",
        { mode: "exclusive", ...(signal ? { signal } : {}) },
        () => {
          started = true;
          return send();
        },
      );
    }
  } catch (error) {
    // Web Locks may be denied by browser storage policy. Never replay a
    // started request, or submit after the page cancelled its pending read.
    if (
      started ||
      signal?.aborted ||
      !(error instanceof DOMException) ||
      error.name !== "SecurityError"
    )
      throw error;
  }
  return send();
}

/** Limit both the headers and response body. An observer leaving the room
 * cancels the original fetch too, even on WebKit without AbortSignal.any. */
export function readWithDeadline<T>(
  path: string,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (parent?.aborted) cancel();
  else parent?.addEventListener("abort", cancel, { once: true });
  const timeout = globalThis.setTimeout(cancel, ms);
  return api<T>(path, { signal: abort.signal }).finally(() => {
    globalThis.clearTimeout(timeout);
    parent?.removeEventListener("abort", cancel);
  });
}

/** Bounded, cancellable initial reads, never an automatic retry of a user action. */
export function openScreenRequest<T>(path: string) {
  const abort = new AbortController();
  return {
    response: readWithDeadline<T>(path, 12_000, abort.signal),
    cancel() {
      abort.abort();
    },
  };
}

export interface MediaItem {
  id: string;
  /** Returned only by the Host library, never by viewer detail endpoints. */
  inActiveProgram?: boolean;
  displayName: string;
  state: "scanning" | "compatible" | "incompatible" | "failed" | "published";
  bytes: number;
  compatibilityReasons: string[];
  durationMs: number | null;
  video: {
    codec: "h264" | "hevc" | null;
    playbackSupport: "broad" | "device-dependent" | "unsupported";
    width: number | null;
    height: number | null;
    fps: number | null;
    pixelFormat: string | null;
  };
  audio: {
    codec: string | null;
    channels: number | null;
    sampleRate: number | null;
  };
  subtitles: Array<{
    id: string;
    language: string;
    label: string;
    format: "webvtt";
  }>;
}

export type { RoomSnapshot } from "@simplewatch/contracts";

export interface LiveStatus {
  draining?: boolean;
  sourceType?: "tab" | "obs";
  obsRejected?: boolean;
  state: "offline" | "online" | "unknown";
  hasVideo: boolean;
  hasAudio: boolean;
  videoTrackCount: number;
  audioTrackCount: number;
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  audioChannelCount?: number | undefined;
  sourceBitrateMbps: number | null;
  sourcePacketLossPercent: number | null;
  sourceHealth: "good" | "degraded" | "poor" | "unknown";
  checkedAt: string;
}

export interface ActiveRoomSummary {
  id: string;
  seatStamp?: string | null;
  createdAt: string;
  memberCount: number;
  onlineCount: number;
  maxMembers: typeof SCREENING_CAPACITY;
  host: { id: string; nickname: string; online: boolean } | null;
  mode: "idle" | "vod" | "live";
  content:
    | { kind: "vod"; id: string; title: string }
    | { kind: "live"; title: string }
    | null;
  live: LiveStatus;
}

export type AccountDestination =
  | { state: "admin" }
  | {
      state: "room";
      roomId: string;
      memberId: string;
      nickname: string;
      role: "host" | "member";
      tookOver: boolean;
    }
  | {
      state: "waiting";
      reason: "no-room" | "room-full" | "left" | "removed";
      roomId: string | null;
      position: number | null;
    }
  | { state: "taken-over"; roomId: string; memberId: string };

export interface AccountSession {
  account: { id: string; username: string; role: "host" | "viewer" };
  csrfToken: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  destination: AccountDestination;
}
