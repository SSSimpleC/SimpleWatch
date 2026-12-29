import type { LiveStatus } from "./api.js";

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

export const hevcRetryNotice =
  "当前设备未能播放 H.265。可点击「观看直播」重试，或请主持人切回 H.264 重新推流。";

export function reportCodec(codec: string | undefined | null) {
  return codec === "H265" ? "hevc" : codec === "H264" ? "h264" : null;
}
