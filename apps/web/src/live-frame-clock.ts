import type { PlaybackStatusSummary } from "@simplewatch/contracts";

type Listener = PlaybackStatusSummary["reports"][number];
type Frame = { rtp: number; atMs: number };
const intervalTicks = 22_500; // one landmark per 250 ms on a 90 kHz video clock

/** Local estimates from compositor deadlines, not proof of physical display. */
export interface LiveCadence {
  readonly intervals: number;
  readonly medianMs: number | null;
  readonly maxMs: number | null;
  readonly longGaps: number | null;
  readonly skippedCallbacks: number;
}

/** Local rolling measurements; slow callback delivery isn't a presentation hitch. */
export type MotionSummary = Readonly<{
  seconds: number;
  intervals: number;
  skipped: number;
  medianMs: number;
  p99Ms: number;
  maxMs: number;
  sourceP99Ms: number | null;
  arrivalP99Ms: number | null;
  longGaps: number;
  doubleIntervals: number;
  sourceGaps: number | null;
  arrivalGaps: number | null;
}>;

type MotionPoint = {
  display: number;
  duration: number;
  source: number | null;
  arrival: number | null;
  skipped: number;
};

// Native numeric sort over a reusable scratch buffer. No per-frame
// React updates, timers, image reads, or 30-second JS comparator sorts.
function ordered(values: Float64Array, length: number) {
  return values.subarray(0, length).sort();
}
const p99 = (values: Float64Array) =>
  values[Math.ceil(values.length * 0.99) - 1]!;

/** Keep the first frame of each bucket as a shared landmark. RTP deltas
 * are media time only and must never be compared with a device clock. */
export class LiveFrameClock {
  private samples: Frame[] = [];
  private calibratedAt = -Infinity;
  private rtt = Infinity;
  private lastPresented = 0;
  private lastDisplayMs = 0;
  private intervals: number[] = [];
  private lastRtp: number | undefined;
  private lastReceived: number | undefined;
  private history: MotionPoint[] = [];
  private scratch: Float64Array | undefined;
  private skippedCallbacks = 0;

  /** Local only. No timestamps, track IDs, or images leave this sampler. */
  public motion(now: number): MotionSummary | null {
    if (!Number.isFinite(now)) return null;
    const points = this.history;
    let from = 0;
    while (
      from < points.length &&
      points[from]!.display - points[from]!.duration < now - 30_000
    )
      from++;
    if (from > 0) points.splice(0, from);
    const last = points.at(-1);
    if (!last || now - last.display > 1200 || last.display - now > 500)
      return null;
    const buffer = (this.scratch ??= new Float64Array(3 * 4800));
    const source = buffer.subarray(4800, 9600),
      arrival = buffer.subarray(9600);
    let count = 0,
      sources = 0,
      arrivals = 0,
      skipped = 0;
    for (const point of points) {
      if (point.skipped) {
        skipped += point.skipped;
        continue;
      }
      buffer[count++] = point.duration;
      if (point.source !== null) source[sources++] = point.source;
      if (point.arrival !== null) arrival[arrivals++] = point.arrival;
    }
    if (count < 16) return null;
    const values = ordered(buffer, count);
    const median = values[(count - 1) >> 1]!;
    // Keep isolated double refreshes (e.g. 50 fps on 60 Hz) out of
    // the sustained-hitch hint, while retaining them in the percentile.
    const gap = Math.max(40, 2 * median - 1);
    let longGaps = 0,
      doubleIntervals = 0,
      sourceGaps = 0,
      arrivalGaps = 0,
      seenSource = false,
      seenArrival = false;
    for (const point of points) {
      if (point.skipped) continue;
      if (point.duration < gap) {
        if (point.duration + 1 >= 2 * median) doubleIntervals++;
        continue;
      }
      longGaps++;
      if (point.source !== null) {
        seenSource = true;
        if (point.source >= gap) sourceGaps++;
      }
      if (point.arrival !== null) {
        seenArrival = true;
        if (point.arrival >= gap) arrivalGaps++;
      }
    }
    return {
      seconds:
        Math.round(
          (last.display - points[0]!.display + points[0]!.duration) / 100,
        ) / 10,
      intervals: count,
      skipped,
      medianMs: median,
      p99Ms: p99(values),
      maxMs: values.at(-1)!,
      sourceP99Ms: sources >= 16 ? p99(ordered(source, sources)) : null,
      arrivalP99Ms: arrivals >= 16 ? p99(ordered(arrival, arrivals)) : null,
      longGaps,
      doubleIntervals,
      sourceGaps: seenSource ? sourceGaps : null,
      arrivalGaps: seenArrival ? arrivalGaps : null,
    };
  }

  public calibrate(rttMs: number, now: number) {
    this.rtt = rttMs;
    this.calibratedAt = now;
  }

  public clear() {
    this.samples.length = 0;
    this.resetMotion();
  }

  public resetMotion() {
    this.lastPresented = 0;
    this.history.length = 0;
    this.lastRtp = undefined;
    this.lastReceived = undefined;
    this.intervals.length = 0;
    this.skippedCallbacks = 0;
  }

  /** Consume once per stats window. Keep the boundary frame so a periodic
   * hitch exactly on a timer tick isn't lost. Nothing here is sent to peers. */
  public takeCadence(): LiveCadence | null {
    const intervals = this.intervals.length;
    const skippedCallbacks = this.skippedCallbacks;
    if (!intervals && !skippedCallbacks) return null;
    const sorted = this.intervals.sort((a, b) => a - b);
    const middle = Math.floor(intervals / 2);
    const medianMs = intervals
      ? (sorted[middle]! + sorted[Math.floor((intervals - 1) / 2)]!) / 2
      : null;
    const maxMs = sorted.at(-1) ?? null;
    // Require a baseline, use the stream's own cadence (including 24p), and
    // tolerate 1 ms of rounding at the two-frame boundary.
    const longGaps =
      medianMs !== null && intervals >= 8
        ? sorted.reduce((n, ms) => n + Number(ms + 1 >= 2 * medianMs), 0)
        : null;
    this.intervals.length = 0;
    this.skippedCallbacks = 0;
    return { intervals, medianMs, maxMs, longGaps, skippedCallbacks };
  }

  public observe(
    rtp: number | undefined,
    expectedDisplayTime: number,
    now: number,
    presentedFrames?: number,
    receivedAt?: number,
  ) {
    if (
      !Number.isFinite(now) ||
      !Number.isFinite(expectedDisplayTime) ||
      Math.abs(expectedDisplayTime - now) > 500
    ) {
      this.lastPresented = 0;
      return;
    }
    // rVFC can be throttled or miss callbacks on a busy main thread. A jump
    // in presentedFrames means the compositor got other frames in between,
    // so that span cannot be measured as a single long frame.
    if (
      presentedFrames !== undefined &&
      Number.isSafeInteger(presentedFrames) &&
      presentedFrames > 0
    ) {
      const elapsed = expectedDisplayTime - this.lastDisplayMs;
      const advance = presentedFrames - this.lastPresented;
      if (this.lastPresented && (advance < 0 || elapsed < 0 || elapsed > 1200))
        this.resetMotion();
      if (this.lastPresented) {
        if (advance > 0 && elapsed > 0) {
          const delta =
            rtp !== undefined && this.lastRtp !== undefined
              ? ((rtp - this.lastRtp) >>> 0) / 90
              : NaN;
          const between =
            receivedAt !== undefined && this.lastReceived !== undefined
              ? receivedAt - this.lastReceived
              : NaN;
          this.history.push({
            display: expectedDisplayTime,
            duration: elapsed,
            skipped: advance - 1,
            source:
              Number.isInteger(rtp) &&
              Number.isInteger(this.lastRtp) &&
              delta > 0 &&
              delta <= 1200
                ? delta
                : null,
            arrival: between >= 0 && between <= 1200 ? between : null,
          });
          if (this.history.length > 4800) this.history.splice(0, 600);
        }
        if (advance > 1) this.skippedCallbacks += advance - 1;
        else if (advance === 1 && elapsed > 0 && this.intervals.length < 512)
          this.intervals.push(elapsed);
      }
      if (!this.lastPresented || advance !== 0) {
        this.lastPresented = presentedFrames;
        this.lastDisplayMs = expectedDisplayTime;
        this.lastRtp = rtp;
        this.lastReceived = receivedAt;
      }
    } else this.lastPresented = 0;
    // RTP metadata may be absent even when presentation is measurable.
    if (
      rtp === undefined ||
      !Number.isInteger(rtp) ||
      rtp < 0 ||
      rtp > 0xffffffff
    )
      return;
    const last = this.samples.at(-1);
    if (last) {
      // Signed modular delta handles normal rollover. Start a fresh history
      // after a jump rather than comparing across two publishers or a sleep.
      const delta = (rtp - last.rtp) | 0;
      if (
        delta < 0 ||
        delta > 180_000 ||
        expectedDisplayTime - last.atMs > 1200 ||
        expectedDisplayTime < last.atMs
      )
        this.clear();
      else if (
        Math.floor(last.rtp / intervalTicks) === Math.floor(rtp / intervalTicks)
      )
        return;
    }
    this.samples.push({ rtp, atMs: expectedDisplayTime });
    if (this.samples.length > 24) this.samples.shift();
  }

  public report(now: number, serverNow: number) {
    const age = now - this.calibratedAt;
    if (
      !(age >= 0 && age < 55_000 && this.rtt >= 0 && this.rtt <= 250) ||
      !Number.isFinite(serverNow) ||
      now - (this.samples.at(-1)?.atMs ?? -Infinity) > 850
    )
      return {};
    const frames = this.samples
      .filter((f) => now - f.atMs <= 4800)
      .map((f) => ({
        rtp: f.rtp,
        atMs: Math.round(serverNow + (f.atMs - now)),
      }));
    return frames.length ? { frames, clockRttMs: Math.round(this.rtt) } : {};
  }
}

export function estimateSpread(listeners: Listener[]): number | null {
  if (listeners.length < 2) return null;
  const displays: Map<number, number>[] = [];
  for (const { report, liveStats, receivedAtMs } of listeners) {
    if (
      report.state !== "playing" ||
      !liveStats?.frames?.length ||
      (liveStats.clockRttMs ?? Infinity) > 250 ||
      report.fps === 0
    )
      return null;
    const recent = new Map<number, number>();
    for (const f of liveStats.frames) {
      if (
        receivedAtMs - f.atMs > 5500 ||
        f.atMs > receivedAtMs + 500 ||
        recent.has(f.rtp)
      )
        return null;
      recent.set(f.rtp, f.atMs);
    }
    if (receivedAtMs - Math.max(...recent.values()) > 1300) return null;
    displays.push(recent);
  }
  const spans: number[] = [];
  for (const frame of displays[0]!.keys()) {
    const times = displays
      .map((endpoint) => endpoint.get(frame))
      .filter((t): t is number => t !== undefined);
    if (times.length === displays.length)
      spans.push(Math.max(...times) - Math.min(...times));
  }
  if (spans.length < 3) return null;
  // Median over multiple identical frames suppresses single delayed callbacks.
  spans.sort((a, b) => a - b);
  return Math.round(spans[Math.floor(spans.length / 2)]!);
}
