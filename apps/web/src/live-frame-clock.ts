import type { PlaybackStatusSummary } from "@simplewatch/contracts";

type Listener = PlaybackStatusSummary["reports"][number];
type Frame = { rtp: number; atMs: number };
const intervalTicks = 22_500; // one landmark per 250 ms on an H.264 90 kHz clock

/** Remember presentation times, never image/audio data or the user's device clock.
 * Keep the first frame in each RTP bucket so late joiners sample the same frames.
 * RTP here is an opaque key: equality only, never a wall time or an elapsed time. */
export class LiveFrameClock {
  private samples: Frame[] = [];
  private calibratedAt = -Infinity;
  private rtt = Infinity;

  public calibrate(rttMs: number, now: number) {
    this.rtt = rttMs;
    this.calibratedAt = now;
  }

  public clear() {
    this.samples.length = 0;
  }

  public observe(
    rtp: number | undefined,
    expectedDisplayTime: number,
    now: number,
  ) {
    if (
      rtp === undefined ||
      !Number.isInteger(rtp) ||
      rtp < 0 ||
      rtp > 0xffffffff ||
      !Number.isFinite(expectedDisplayTime) ||
      Math.abs(expectedDisplayTime - now) > 500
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
