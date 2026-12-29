import type {
  PlaybackStatus,
  PlaybackStatusSummary,
} from "@simplewatch/contracts";

type Listener = PlaybackStatusSummary["reports"][number];
type Receiver = NonNullable<Listener["liveReceiver"]>;
type Hint = Exclude<Receiver, "hevc-decoding" | "hevc-failed">;

// Do not use canPlayType (file playback) to predict WebRTC. A browser can
// withhold capabilities and a listed profile can still fail negotiation.
export function declaredHevc(
  read = () => RTCRtpReceiver.getCapabilities("video")?.codecs,
): Hint {
  try {
    const codecs = read()?.map(({ mimeType }) => mimeType.toLowerCase()) ?? [];
    if (codecs.includes("video/h265") || codecs.includes("video/hevc"))
      return "hevc-listed";
    if (codecs.includes("video/h264")) return "hevc-unlisted";
  } catch {
    /* Old browsers and privacy modes may not expose the API. */
  }
  return "unknown";
}

export function receiverReport(
  hint: Hint,
  report: Pick<PlaybackStatus, "state" | "liveStats">,
  signal: string | undefined,
  measuredCodec: string | null | undefined,
  stoppedHevc: boolean,
): Receiver {
  if (signal === "H265") {
    if (stoppedHevc) return "hevc-failed";
    if (
      measuredCodec === "H265" &&
      report.state === "playing" &&
      (report.liveStats?.decodedFps ?? 0) > 0
    )
      return "hevc-decoding";
  }
  return hint;
}

export function receiverLabel(
  receiver: Listener["liveReceiver"],
  hevc: boolean,
) {
  if (hevc && receiver === "hevc-decoding") return "正在解码";
  if (hevc && receiver === "hevc-failed") return "未能播放";
  if (receiver === "hevc-listed") return "已声明支持";
  if (receiver === "hevc-unlisted") return "未声明支持";
  return "待确认";
}

export function receiverAdvice(listeners: Listener[], hevc: boolean) {
  const failed = listeners.filter((l) => l.liveReceiver === "hevc-failed");
  if (hevc && failed.length) {
    return (
      failed.map((l) => l.nickname).join("、") +
      " 未能播放 H.265。建议在 OBS 停止推流，切回 H.264 后重新推流。"
    );
  }
  return null;
}

export function codecPreview(
  listeners: Listener[],
  onlineIds = listeners.map((l) => l.memberId),
) {
  const current = listeners.filter((l) => onlineIds.includes(l.memberId));
  const tentative = current.filter((l) => l.liveReceiver === "hevc-unlisted");
  if (tentative.length)
    return (
      tentative.map((l) => l.nickname).join("、") +
      " 的浏览器未声明支持 H.265 直播，建议选 H.264。"
    );
  if (
    onlineIds.length > 0 &&
    onlineIds.every((id) =>
      current.some(
        (l) => l.memberId === id && l.liveReceiver === "hevc-listed",
      ),
    )
  )
    return "当前观众的浏览器均声明支持 H.265，实际兼容性以开播后为准。";
  return "尚未确认全部观众的 H.265 兼容性，推荐 H.264。";
}
