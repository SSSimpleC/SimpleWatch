import samples from "./channel-cues.wav?inline";
import type { VoiceMember } from "./types.js";

// Track real channel arrivals across routes, retries and device handoffs.
export class ChannelEntryCues {
  private channel = "";
  private readonly seen = new Set<string>();
  private readonly departed = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private readonly exits = new Map<string, number>();

  reset() {
    this.channel = "";
    this.seen.clear();
    this.departed.clear();
    this.pending.clear();
    this.exits.clear();
  }

  observe(
    channelId: string,
    self: string,
    members: readonly VoiceMember[],
    enabled: boolean,
    now = performance.now(),
  ) {
    const present = new Set(members.map((member) => member.id));
    if (!present.has(self)) return;
    const key = channelId + ":" + self;
    const initial = this.channel !== key;
    if (initial) {
      this.channel = key;
      this.departed.clear();
      this.seen.clear();
      this.pending.clear();
      this.exits.clear();
    }
    // Coalesce a short reconnect or tab takeover. A real departure is
    // announced even when no later participant event arrives.
    this.settle(now);
    for (const id of this.seen) {
      if (present.has(id)) this.departed.delete(id);
      else if (!this.departed.has(id)) this.departed.set(id, now);
    }
    if (!enabled) this.silence();
    for (const id of this.pending.keys()) {
      if (!enabled || !present.has(id)) this.pending.delete(id);
    }
    for (const id of present) {
      if (enabled && !this.seen.has(id) && (!initial || id === self))
        this.pending.set(id, now + 5000);
      this.seen.add(id);
    }
  }

  private settle(now: number) {
    for (const [id, since] of this.departed) {
      if (now - since < 1050) continue;
      this.departed.delete(id);
      this.seen.delete(id);
      this.exits.set(id, since + 3800);
    }
  }

  nextDelay(now = performance.now()) {
    if (!this.departed.size) return null;
    return Math.max(
      1,
      Math.ceil(Math.min(...this.departed.values()) + 1050 - now),
    );
  }

  silence() {
    this.pending.clear();
    this.exits.clear();
    for (const id of this.departed.keys()) this.seen.delete(id);
    this.departed.clear();
  }

  drain(now = performance.now()): SoundCue[] {
    this.settle(now);
    const cues: SoundCue[] = [];
    for (const expires of this.exits.values())
      if (now < expires) cues.push("exit");
    for (const expires of this.pending.values())
      if (now < expires) cues.push("entry");
    this.pending.clear();
    this.exits.clear();
    return cues;
  }
}

// Two short original felt/ceramic transients, 250 ms apart. Reverse only
// pitch order: reversing the samples would turn the decay into a sharp cut.
const gestures = {
  entry: { offset: 0.25, pitch: [0.63, 0.84], spacing: 0.105, volume: 0.51 },
  exit: { offset: 0.25, pitch: [0.84, 0.63], spacing: 0.105, volume: 0.45 },
  open: { offset: 0, pitch: [0.76, 0.95, 1.14], spacing: 0.076, volume: 0.4 },
  close: { offset: 0, pitch: [1.14, 0.95, 0.76], spacing: 0.076, volume: 0.36 },
} as const;
export type SoundCue = keyof typeof gestures;

export class LocalCuePlayer {
  private nextStart = 0;
  private generation = 0;
  private readonly active = new Set<() => void>();
  private readonly buffer: Promise<AudioBuffer | null>;

  constructor(
    private readonly context: AudioContext,
    private readonly master: GainNode,
  ) {
    this.buffer = this.decode().catch(() => null);
  }

  private async decode() {
    if (!this.context.decodeAudioData) return null;
    const encoded = samples.slice(samples.indexOf(",") + 1);
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return this.context.decodeAudioData(bytes.buffer);
  }

  play(kind: SoundCue) {
    const { context, generation } = this;
    if (context.state !== "running") return;
    const queued = context.currentTime;
    void this.buffer
      .then((buffer) => {
        if (
          !buffer ||
          generation !== this.generation ||
          context.state !== "running" ||
          context.currentTime - queued > 0.4
        )
          return;
        const g = gestures[kind];
        const start = Math.max(context.currentTime + 0.006, this.nextStart);
        // Never play a long backlog of notifications after a group reconnect.
        if (start - context.currentTime > 0.65) return;
        this.nextStart = start + g.spacing * (g.pitch.length - 1) + 0.125;
        g.pitch.forEach((rate, i) => {
          const time = start + i * g.spacing;
          const voice = context.createBufferSource();
          const envelope = context.createGain();
          const release = () => {
            this.active.delete(cancel);
            voice.onended = null;
            voice.disconnect();
            envelope.disconnect();
          };
          const cancel = () => {
            try {
              voice.stop();
            } finally {
              release();
            }
          };
          try {
            voice.onended = release;
            voice.buffer = buffer;
            voice.playbackRate.setValueAtTime(rate, time);
            envelope.gain.setValueAtTime(0, time);
            envelope.gain.linearRampToValueAtTime(g.volume, time + 0.009);
            envelope.gain.linearRampToValueAtTime(0, time + 0.195);
            voice.connect(envelope);
            envelope.connect(this.master);
            voice.start(time, g.offset, 0.232);
            this.active.add(cancel);
          } catch {
            release();
          }
        });
      })
      .catch(() => undefined);
  }

  clear() {
    this.generation++;
    this.nextStart = 0;
    for (const release of this.active) release();
  }
}
