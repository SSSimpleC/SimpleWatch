import type { LiveViewerStats } from "./live-stats.js";

export interface FreezeObservation {
  readonly generation: string | number;
  readonly atMs: number;
  readonly foreground: boolean;
  readonly enabled: boolean;
  readonly started: boolean;
  readonly videoBytesReceived: number | null;
  readonly renderedFrames: number | null;
  /** Only supplied for a disconnected peer. Missing deltas are not silence. */
  readonly disconnected?: {
    readonly canRejoin: boolean;
    readonly sourceAgeMs: number;
    readonly videoMbps: number | null;
    readonly audioKbps: number | null;
  };
}

function silentDisconnect({ disconnected }: FreezeObservation) {
  return (
    disconnected?.canRejoin === true &&
    disconnected.sourceAgeMs >= 0 &&
    disconnected.sourceAgeMs <= 5_000 &&
    disconnected.videoMbps === 0 &&
    disconnected.audioKbps === 0
  );
}

/** Keep one instance for the room lifetime; replacing a reader must not reset the retry budget. */
export class LiveFreezeRecovery {
  private previous: FreezeObservation | null = null;
  private stalledSince: number | null = null;
  private disconnectedSince: number | null = null;
  private recoveries: number[] = [];
  private latencyWindow: {
    generation: number;
    start: number;
    last: number;
    count: number;
  } | null = null;
  private triedLiveEdge = false;

  /** One exceptional rejoin per room, never a seek or rate change. Missing
   * network-floor counters cannot distinguish congestion from avoidable lag.
   * Consume the normal recovery budget and never cut off an unstable stream. */
  public shouldReturnToEdge(
    generation: number,
    now: number,
    stats: LiveViewerStats,
    active: boolean,
  ) {
    if (
      this.triedLiveEdge ||
      !active ||
      !stats.videoDataGrowing ||
      (stats.jitterBufferMs ?? 0) < 1250 ||
      (stats.minimumBufferMs ?? Infinity) > 350 ||
      (stats.renderedFramesPerSecond ?? 0) < 15 ||
      (stats.droppedFramesPerSecond ?? Infinity) > 1 ||
      (stats.packetLossPercent ?? Infinity) > 0.5 ||
      (stats.rttMs ?? Infinity) > 180 ||
      stats.freezes !== 0
    ) {
      this.latencyWindow = null;
      return false;
    }
    const window = this.latencyWindow;
    if (
      !window ||
      window.generation !== generation ||
      now <= window.last ||
      now - window.last > 2500
    ) {
      this.latencyWindow = { generation, start: now, last: now, count: 1 };
      return false;
    }
    window.count++;
    window.last = now;
    if (window.count < 5 || now - window.start < 6500) return false;
    this.latencyWindow = null;
    if (!this.requestRetry(now)) return false;
    this.triedLiveEdge = true;
    return true;
  }

  public shouldRecover(
    current: FreezeObservation,
    onRetryLimit?: () => void,
  ): boolean {
    if (!current.foreground) this.latencyWindow = null;
    const previous = this.previous;
    this.previous = current;
    const valid =
      previous !== null &&
      previous.generation === current.generation &&
      current.atMs > previous.atMs &&
      current.atMs - previous.atMs <= 2_500 &&
      current.foreground &&
      previous.foreground &&
      current.enabled &&
      previous.enabled &&
      current.started &&
      previous.started &&
      current.renderedFrames !== null &&
      previous.renderedFrames !== null &&
      current.videoBytesReceived !== null &&
      previous.videoBytesReceived !== null;
    if (!valid || current.renderedFrames !== previous.renderedFrames) {
      this.stalledSince = null;
      this.disconnectedSince = null;
      return false;
    }
    if (current.disconnected || previous.disconnected) {
      // A disconnected peer can recover without replacing the reader. Wait
      // for a full quiet window independent of any earlier decoder freeze.
      this.stalledSince = null;
      if (
        !silentDisconnect(current) ||
        !silentDisconnect(previous) ||
        current.videoBytesReceived !== previous.videoBytesReceived
      ) {
        this.disconnectedSince = null;
        return false;
      }
      this.disconnectedSince ??= previous.atMs;
      if (current.atMs - this.disconnectedSince < 5_000) return false;
      this.disconnectedSince = null;
      return this.reserveRecovery(current.atMs, onRetryLimit);
    }
    if (current.videoBytesReceived <= previous.videoBytesReceived) {
      this.stalledSince = null;
      return false;
    }
    this.stalledSince ??= previous.atMs;
    if (current.atMs - this.stalledSince < 3_000) return false;
    if (!this.reserveRecovery(current.atMs, onRetryLimit)) return false;
    this.stalledSince = null;
    return true;
  }

  // Notify only after a confirmed freeze or silent disconnect, not for
  // optional live-edge optimisation or merely using the second retry.
  private reserveRecovery(atMs: number, onRetryLimit?: () => void): boolean {
    if (this.requestRetry(atMs)) return true;
    onRetryLimit?.();
    return false;
  }

  /** The same budget covers explicit connection errors, avoiding two independent retry loops. */
  public requestRetry(atMs: number): boolean {
    this.recoveries = this.recoveries.filter(
      (time) => atMs >= time && atMs - time < 60_000,
    );
    if (this.recoveries.length >= 2) return false;
    this.recoveries.push(atMs);
    return true;
  }
}

export interface RenderedFrameObserver {
  getCount(): number | null;
  getMediaTime(): number | null;
  stop(): void;
}

/** Decode counters cannot prove that the browser actually presented a frame. */
export function observeRenderedFrames(
  video: HTMLVideoElement,
): RenderedFrameObserver {
  if (typeof video.requestVideoFrameCallback !== "function")
    return {
      getCount: () => null,
      getMediaTime: () => null,
      stop: () => undefined,
    };
  let stopped = false;
  let count = 0;
  let mediaTime: number | null = null;
  let handle = 0;
  const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
    if (stopped) return;
    // presentedFrames includes frames missed while JS was busy; counting callbacks alone undercounts.
    count = metadata.presentedFrames;
    mediaTime = metadata.mediaTime;
    handle = video.requestVideoFrameCallback(onFrame);
  };
  handle = video.requestVideoFrameCallback(onFrame);
  return {
    getCount: () => count,
    getMediaTime: () => mediaTime,
    stop: () => {
      stopped = true;
      if (typeof video.cancelVideoFrameCallback === "function")
        video.cancelVideoFrameCallback(handle);
    },
  };
}
