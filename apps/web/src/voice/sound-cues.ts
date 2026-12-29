import type { VoiceMember } from "./types.js";

// Track real channel arrivals across routes, retries and device handoffs.
export class ChannelEntryCues {
  private channel = "";
  private readonly seen = new Set<string>();
  private readonly departed = new Map<string, number>();
  private readonly pending = new Map<string, number>();

  reset() {
    this.channel = "";
    this.seen.clear();
    this.departed.clear();
    this.pending.clear();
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
    }
    // A brief handoff or reconnect should not sound like a new arrival,
    // but someone who left and returned later should be audible again.
    for (const id of this.seen) {
      if (!present.has(id) && !this.departed.has(id))
        this.departed.set(id, now);
      const left = this.departed.get(id);
      if (left !== undefined && now - left >= 5000) this.seen.delete(id);
      if (present.has(id) || !this.seen.has(id)) this.departed.delete(id);
    }
    for (const id of this.pending.keys()) {
      if (!enabled || !present.has(id)) this.pending.delete(id);
    }
    for (const id of present) {
      if (enabled && !this.seen.has(id) && (!initial || id === self))
        this.pending.set(id, now + 5000);
      this.seen.add(id);
    }
  }

  drain(now = performance.now()) {
    let count = 0;
    for (const expires of this.pending.values()) if (now < expires) count++;
    this.pending.clear();
    return count;
  }
}

// Single, fixed-frequency UI pulses. A short attack and release avoid clicks.
const pulses = {
  entry: { hz: 735, duration: 0.115 },
  open: { hz: 980, duration: 0.065 },
  close: { hz: 420, duration: 0.075 },
};
export type SoundCue = keyof typeof pulses;

export class LocalCuePlayer {
  private nextStart = 0;
  private readonly active = new Set<() => void>();

  constructor(
    private readonly context: AudioContext,
    private readonly master: GainNode,
  ) {}

  play(kind: SoundCue) {
    const { context } = this;
    if (context.state !== "running" || !context.createOscillator) return;
    const { hz, duration } = pulses[kind];
    const start = Math.max(context.currentTime, this.nextStart);
    const end = start + duration;
    const tone = context.createOscillator();
    const envelope = context.createGain();
    const release = () => {
      this.active.delete(release);
      tone.onended = null;
      tone.disconnect();
      envelope.disconnect();
    };
    this.active.add(release);
    try {
      tone.onended = release;
      tone.frequency.setValueAtTime(hz, start);
      envelope.gain.setValueAtTime(0, start);
      envelope.gain.linearRampToValueAtTime(0.1, start + 0.008);
      envelope.gain.linearRampToValueAtTime(0, end);
      tone.connect(envelope);
      envelope.connect(this.master);
      tone.start(start);
      tone.stop(end);
      this.nextStart = end + 0.05;
    } catch {
      release();
    }
  }

  clear() {
    this.nextStart = 0;
    for (const release of this.active) release();
  }
}
