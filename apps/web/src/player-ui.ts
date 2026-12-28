import type { LiveStatus } from "./api.js";
import type { LiveViewerStats } from "./live-stats.js";
import type { VodPhase } from "./vod-controller.js";

export function liveBadge(
  source: LiveStatus | undefined,
  state: LiveStatus["state"] | undefined,
  issue: boolean,
  viewer: Pick<
    LiveViewerStats,
    "health" | "packetLossPercent" | "freezes"
  > | null,
  interrupted: boolean,
) {
  if (source?.draining) return { label: "正在切换", tone: "idle" };
  if (issue) return { label: "检查信号", tone: "poor" };
  if (state !== "online")
    return {
      label:
        state === "offline"
          ? "等待推流"
          : state === "unknown"
            ? "状态未知"
            : "正在检查",
      tone: "idle",
    };
  if (interrupted) return { label: "接收中断", tone: "poor" };
  const upstream = source?.sourceHealth;
  if (upstream === "poor") return { label: "上行较差", tone: "poor" };
  if (viewer?.health === "poor") return { label: "接收较差", tone: "poor" };
  if (upstream === "degraded" || (source?.sourcePacketLossPercent ?? 0) > 0)
    return { label: "上行波动", tone: "degraded" };
  if (
    viewer &&
    (viewer.health === "degraded" ||
      (viewer.packetLossPercent ?? 0) > 0 ||
      (viewer.freezes ?? 0) > 0)
  )
    return { label: "接收波动", tone: "degraded" };
  const healthy =
    upstream === "good" &&
    (source?.sourceBitrateMbps ?? 0) > 0 &&
    source?.sourcePacketLossPercent === 0 &&
    (!viewer || viewer.health === "good");
  return { label: "信号在线", tone: healthy ? "good" : "idle" };
}

export function mediaErrorMessage(
  code: number | null,
  codec?: string | null,
): string {
  if (code === 1) return "节目加载已中止，可重新获取最新进度后重试";
  if (code === 2)
    return "节目网络请求失败，请检查连接；重新加载会重新验证访问权限";
  if (code === 3)
    return `当前设备解码失败${codec ? `（${codec}）` : ""}；服务器不会转码，请检查文件及设备支持`;
  if (code === 4)
    return "节目格式不受支持或媒体地址不可用，请检查文件状态及访问权限；服务器不会转码";
  return "节目暂不可用，请检查网络、访问权限和文件状态";
}

export function vodPhaseLabel(phase: VodPhase | undefined): string {
  switch (phase) {
    case "disabled":
      return "等待播放";
    case "preparing":
      return "正在等待影片信息与同步时刻";
    case "seeking":
      return "正在同步到主持人的进度";
    case "buffering":
      return "正在缓冲目标位置";
    case "autoplay-blocked":
      return "需要点击后继续播放";
    case "error":
      return "同步未完成，请重试";
    case "paused":
      return "已暂停";
    case "playing":
      return "正在播放";
    default:
      return "正在准备";
  }
}
