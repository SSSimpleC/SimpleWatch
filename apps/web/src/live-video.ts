import type { LiveStatus } from "./api.js";
import type { LiveViewerStats } from "./live-stats.js";

type Signal = Pick<LiveStatus, "sourceType" | "videoCodec">;

// Keep the last confirmed signal across polling failures and brief offline
// transitions. A missing field is not evidence of an encoder change.
export function liveSignalChange(
  previous: Signal,
  status: Signal & Pick<LiveStatus, "state">,
) {
  if (status.state !== "online") return { signal: previous, replace: false };
  const next = {
    ...previous,
    ...(status.sourceType && { sourceType: status.sourceType }),
    ...(status.videoCodec && { videoCodec: status.videoCodec }),
  };
  const replace =
    (previous.sourceType !== undefined &&
      previous.sourceType !== next.sourceType) ||
    (previous.videoCodec !== undefined &&
      previous.videoCodec !== next.videoCodec);
  return { signal: next, replace };
}

export type HevcFailure = "hevc-offer" | "hevc-answer" | "hevc-decode";

export function hevcNotice(reason: HevcFailure): string {
  switch (reason) {
    case "hevc-offer":
      return "浏览器本次未提供 H.265 直播接收格式。请在「诊断」检测，检查图形加速后重试。";
    case "hevc-answer":
      return "本次直播未协商到 H.265 视频轨，请重新连接。";
    case "hevc-decode":
      return "浏览器未能解出 H.265 画面。请在「诊断」检测，检查图形加速和解码组件后重试。";
  }
}

// A timeout, a late ICE connection or missing counters alone do not implicate HEVC.
// Require inbound complete video frames, growing payload, no observed decode and a
// fresh, foreground measurement from the current reader.
export function hasUndecodedHevc(
  sample: Pick<
    LiveViewerStats,
    | "videoCodec"
    | "videoDataGrowing"
    | "receivedFramesPerSecond"
    | "decodedFramesPerSecond"
  > | null,
  ageMs: number,
): boolean {
  return (
    !!sample &&
    ageMs >= 0 &&
    ageMs <= 2500 &&
    sample.videoCodec === "H265" &&
    sample.videoDataGrowing &&
    (sample.receivedFramesPerSecond ?? 0) > 0 &&
    sample.decodedFramesPerSecond === 0
  );
}

export function noVodPicture(
  video: Pick<
    HTMLVideoElement,
    | "paused"
    | "seeking"
    | "readyState"
    | "videoWidth"
    | "videoHeight"
    | "currentTime"
    | "error"
  >,
  playedSince: number,
) {
  if (
    video.paused ||
    video.seeking ||
    video.error ||
    video.readyState < 2 ||
    video.videoWidth ||
    video.videoHeight
  )
    return false;
  return Number.isFinite(playedSince) && video.currentTime - playedSince >= 3;
}

export function reportCodec(codec: string | undefined | null) {
  return codec === "H265" ? "hevc" : codec === "H264" ? "h264" : null;
}
