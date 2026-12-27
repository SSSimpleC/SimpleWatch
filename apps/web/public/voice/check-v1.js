// A bounded local probe, never a monitor. The render output stays silent.
// Stop at exactly four seconds of samples even if the main thread is busy.
class VoiceCheck extends AudioWorkletProcessor {
  constructor({ processorOptions: { channels } }) {
    super();
    this.samples = Array.from(
      { length: channels === 2 ? 2 : 1 },
      () => new Float32Array(sampleRate * 4),
    );
    this.skip = Math.ceil(sampleRate * 0.15);
    this.at = 0;
    this.closed = false;
    this.port.onmessage = () => {
      this.closed = true;
      this.samples = [];
    };
  }
  process(inputs, outputs) {
    if (this.closed) return false;
    for (const channel of outputs[0]) channel.fill(0);
    const block = inputs[0];
    if (!block?.[0]) return true;
    const start = Math.min(this.skip, block[0].length);
    this.skip -= start;
    const left = this.samples[0].length - this.at;
    const count = Math.min(left, block[0].length - start);
    if (count <= 0) return true;
    for (let i = 0; i < this.samples.length; i++)
      this.samples[i].set(
        (block[i] ?? block[0]).subarray(start, start + count),
        this.at,
      );
    this.at += count;
    if (this.at === this.samples[0].length) {
      this.closed = true;
      this.port.postMessage(
        this.samples,
        this.samples.map((s) => s.buffer),
      );
      this.samples = [];
      return false;
    }
    return true;
  }
}
registerProcessor("sw-voice-check", VoiceCheck);
