/**
 * Periodic observation is deliberately sparse. A paused video has no frame
 * callbacks to wake it, so otherwise a start can miss its anchor by 250 ms
 * and the very first play() is followed by a second, needless small seek.
 * This clock owns no transport state: the controller is still the only writer.
 */
export class TransportWake {
  private readonly deadlines = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    private readonly serverNow: () => number,
    private readonly tick: () => void,
  ) {}

  public schedule(atMs: number) {
    if (
      !Number.isFinite(atMs) ||
      atMs <= this.serverNow() ||
      this.deadlines.has(atMs)
    )
      return;
    this.deadlines.add(atMs);
    this.arm();
  }

  public recalibrate() {
    if (this.deadlines.size) this.arm();
  }

  public clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deadlines.clear();
  }

  private arm() {
    clearTimeout(this.timer);
    if (!this.deadlines.size) return;
    const next = Math.min(...this.deadlines);
    // Re-read the calibrated clock after sleeping. A browser can wake early
    // or a new clock sample may have moved the deadline during a command.
    const delay = Math.max(
      0,
      Math.min(60_000, Math.ceil(next - this.serverNow())),
    );
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = this.serverNow();
      let due = false;
      for (const deadline of this.deadlines) {
        if (deadline <= now) {
          this.deadlines.delete(deadline);
          due = true;
        }
      }
      this.arm();
      if (due) this.tick();
    }, delay);
  }
}
