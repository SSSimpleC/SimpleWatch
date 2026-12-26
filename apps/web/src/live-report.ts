import type {
  PlaybackStatus,
  PlaybackStatusSummary,
} from "@simplewatch/contracts";
import type { LiveViewerStats } from "./live-stats.js";

function bounded(value: number | null, max: number) {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= max
    ? Math.round(value * 100) / 100
    : null;
}

/** Never forward raw reports, addresses, identifiers or values from an old tab. */
export function livePlaybackFields(
  stats: LiveViewerStats | null,
  ageMs: number,
  visible: boolean,
  freezes: number | null,
): Pick<PlaybackStatus, "fps" | "liveStats"> {
  if (!visible || !stats || !(ageMs >= 0 && ageMs <= 3500))
    return { fps: null };
  return {
    fps: bounded(stats.renderedFramesPerSecond, 1000),
    liveStats: {
      bitrateMbps: bounded(stats.bitrateMbps, 1000),
      audioKbps: bounded(stats.audioKbps, 2000),
      jitterBufferMs: bounded(stats.jitterBufferMs, 60_000),
      packetLossPercent: bounded(stats.packetLossPercent, 100),
      decodedFps: bounded(stats.decodedFramesPerSecond, 1000),
      freezes: Number.isInteger(freezes) ? bounded(freezes, 1000) : null,
    },
  };
}

type Listener = PlaybackStatusSummary["reports"][number];

export function currentListeners(
  summary: PlaybackStatusSummary | null | undefined,
  revision: number | undefined,
  host: string | null | undefined,
  serverNowMs: number,
): Listener[] {
  const now = Math.max(serverNowMs, summary?.serverNowMs ?? 0);
  return (
    summary?.reports.filter(
      ({ memberId, report, receivedAtMs }) =>
        memberId !== host &&
        report.mode === "live" &&
        report.revision === revision &&
        now - receivedAtMs < 8000 &&
        receivedAtMs <= now,
    ) ?? []
  );
}

export function listenerCondition({ report, liveStats }: Listener) {
  if (report.state === "user-action-required") return "等待播放";
  if (report.state === "error") return "中断";
  if (report.state !== "playing") return "连接中";
  if ((liveStats?.packetLossPercent ?? 0) > 1) return "下行丢包";
  if ((liveStats?.freezes ?? 0) > 0 || report.fps === 0) return "画面停顿";
  if ((liveStats?.jitterBufferMs ?? 0) >= 500) return "缓冲偏高";
  if (
    (liveStats?.decodedFps ?? 0) >= 12 &&
    report.fps != null &&
    report.fps < (liveStats?.decodedFps ?? 0) * 0.75
  )
    return "呈现偏慢";
  if (report.fps == null) return "待测量";
  if (liveStats?.audioKbps === 0) return "音频无数据";
  return "播放中";
}
