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
  livePipeline = false,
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
      ...(livePipeline && {
        receivedFps: bounded(stats.receivedFramesPerSecond, 1000),
        minimumBufferMs: bounded(stats.minimumBufferMs, 60_000),
      }),
      freezes: Number.isInteger(freezes) ? bounded(freezes, 1000) : null,
    },
  };
}

type Listener = PlaybackStatusSummary["reports"][number];

/** No raw timing reports; ignore incomplete windows and heavily throttled callbacks. */
export function hostMotion(
  m: LiveViewerStats["motion"],
): Listener["liveMotion"] {
  if (!m || m.seconds < 6 || m.intervals < 100 || m.skipped > m.intervals / 4)
    return;
  const values = {
    seconds: Math.min(30, Math.floor(m.seconds)),
    medianMs: Math.round(m.medianMs),
    p99Ms: Math.round(m.p99Ms),
    doubles: m.doubleIntervals,
    longGaps: m.longGaps,
  };
  if (
    !Object.values(values).every(Number.isSafeInteger) ||
    values.medianMs < 1 ||
    values.medianMs > values.p99Ms ||
    values.p99Ms > 1200 ||
    values.doubles < 0 ||
    values.longGaps < 0 ||
    values.doubles + values.longGaps > 4800
  )
    return;
  return values;
}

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

function pipelineReading({
  report,
  liveStats,
  livePipeline,
  liveMotion,
}: Listener) {
  if (report.state !== "playing" || !liveStats) return null;
  const { decodedFps, packetLossPercent, jitterBufferMs } = liveStats;
  const received = livePipeline?.receivedFps;
  const minimum = livePipeline?.minimumBufferMs;
  if (packetLossPercent != null && packetLossPercent > 1) return "下行丢包";
  if (jitterBufferMs != null && jitterBufferMs >= 500)
    return minimum != null && minimum < 250 && jitterBufferMs - minimum >= 350
      ? "缓冲积压"
      : "缓冲偏高";
  if (report.fps == null || decodedFps == null) return null;
  if (decodedFps >= 12 && report.fps < decodedFps * 0.75) return "呈现偏慢";
  if (received != null && received >= 12 && decodedFps < received * 0.75)
    return "解码偏慢";
  if (
    received != null &&
    received > 0 &&
    received < 18 &&
    decodedFps > 0 &&
    decodedFps < 18 &&
    report.fps > 0 &&
    report.fps < 18 &&
    (liveStats.bitrateMbps ?? 0) > 0
  )
    return "接收低帧";
  // A 50/60 Hz mismatch or occasional double interval alone is not an outage.
  if (
    liveMotion &&
    liveMotion.p99Ms >= Math.max(40, 1.9 * liveMotion.medianMs) &&
    liveMotion.longGaps >= liveMotion.seconds * 0.75
  )
    return "帧间隔不均";
  return null;
}

type Trend = {
  revision: number;
  at: number;
  count: number;
  reading: NonNullable<ReturnType<typeof pipelineReading>>;
};

export type ListenerTrends = ReadonlyMap<string, Trend>;

/** A summary is broadcast on ANY member update; never count the same report twice. */
export function advanceTrends(
  previous: ListenerTrends,
  listeners: Listener[],
): ListenerTrends {
  const next = new Map<string, Trend>();
  const newest = Math.max(...listeners.map((item) => item.receivedAtMs));
  for (const listener of listeners) {
    const { memberId, report, receivedAtMs: at } = listener;
    const reading = pipelineReading(listener);
    if (!reading || newest - at > 3500) continue;
    const last = previous.get(memberId);
    const same = last?.revision === report.revision && last.reading === reading;
    if (same && last.at === at) {
      next.set(memberId, last);
      continue;
    }
    const consecutive = same && at - last.at >= 1000 && at - last.at <= 3500;
    next.set(memberId, {
      revision: report.revision,
      at,
      reading,
      count: consecutive ? Math.min(last.count + 1, 3) : 1,
    });
  }
  if (
    next.size === previous.size &&
    [...next].every(([id, trend]) => previous.get(id) === trend)
  )
    return previous;
  return next;
}

export function listenerCondition(
  { memberId, report, liveStats, receivedAtMs }: Listener,
  trends?: ListenerTrends,
) {
  if (report.state === "user-action-required") return "等待播放";
  if (report.state === "error") return "中断";
  if (report.state !== "playing") return "连接中";
  if ((liveStats?.freezes ?? 0) > 0 || report.fps === 0) return "画面停顿";
  const trend = trends?.get(memberId);
  if (
    trend &&
    trend.count >= 3 &&
    trend.at === receivedAtMs &&
    trend.revision === report.revision
  )
    return trend.reading;
  if (report.fps == null) return "待测量";
  if (liveStats?.audioKbps === 0) return "音频无数据";
  return "播放中";
}

/** Only describe measured stages; never infer the publisher's actual FPS. */
export function pipelineAdvice(listeners: Listener[], trends: ListenerTrends) {
  const playing = listeners.filter(({ report }) => report.state === "playing");
  const conditions = playing.map((item) => listenerCondition(item, trends));
  const low = conditions.filter((condition) => condition === "接收低帧").length;
  if (low >= 2)
    return `${low}/${playing.length} 人接收持续低于 18 fps。若画面在动，请核对推流输出和上行。`;
  const irregular = conditions.filter((v) => v === "帧间隔不均").length;
  if (irregular >= 2)
    return `${irregular} 人有连续长帧，请对照原画面、OBS 采集和上行。`;
  const delayed = conditions.filter(
    (condition) => condition === "缓冲积压",
  ).length;
  if (delayed >= 2)
    return `${delayed}/${playing.length} 人接收缓冲持续高于最低值。若确实落后，可请其中一人重连对比。`;
  return null;
}
