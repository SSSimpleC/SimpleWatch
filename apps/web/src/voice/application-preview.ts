/** Local-only level check. The analyser has no output connection. Do not
 * preserve consent across sources, suspended contexts or hidden tabs. */
export class ApplicationPreview {
  private readonly input: MediaStreamAudioSourceNode;
  private readonly meter: AnalyserNode;
  private readonly samples = new Float32Array(2048);
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly expires = Date.now() + 30_000;
  private hits = 0;
  private lastSample = -Infinity;
  private lastClock = -Infinity;

  constructor(
    private readonly context: AudioContext,
    track: MediaStreamTrack,
    private readonly onLevel: (level: number, ready: boolean) => void,
    private readonly onTimeout: () => void,
  ) {
    this.input = context.createMediaStreamSource(new MediaStream([track]));
    this.meter = context.createAnalyser();
    this.meter.fftSize = this.samples.length;
    this.input.connect(this.meter);
    this.timer = setInterval(() => this.sample(), 120);
  }

  private foreground() {
    return (
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      this.context.state === "running"
    );
  }

  get expired() {
    return Date.now() >= this.expires;
  }

  get ready() {
    const age = performance.now() - this.lastSample;
    return (
      this.hits >= 3 &&
      this.foreground() &&
      !this.expired &&
      age >= 0 &&
      age <= 450
    );
  }

  invalidate() {
    this.hits = 0;
    this.lastSample = -Infinity;
    this.lastClock = this.context.currentTime;
    this.onLevel(0, false);
  }

  private sample() {
    if (this.expired) return this.onTimeout();
    const clock = this.context.currentTime;
    if (!this.foreground() || clock <= this.lastClock) return this.invalidate();
    this.lastClock = clock;
    this.meter.getFloatTimeDomainData(this.samples);
    let peak = 0;
    for (const sample of this.samples) peak = Math.max(peak, Math.abs(sample));
    const now = performance.now();
    if (now - this.lastSample > 450) this.hits = 0;
    this.hits = peak > 0.0001 ? Math.min(this.hits + 1, 3) : 0;
    this.lastSample = now;
    this.onLevel(Math.min(1, Math.round(peak * 1000) / 1000), this.ready);
  }

  stop() {
    clearInterval(this.timer);
    this.input.disconnect();
    this.meter.disconnect();
    this.samples.fill(0);
  }
}
