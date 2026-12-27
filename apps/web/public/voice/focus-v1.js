// Render thread: 10 ms blocks. A response for job N contains the signal from
// block N-2. At N+3 we use that output OR the time-aligned original. A stall
// is never paid for by accumulating more latency. No promises in process().
const FRAME = 480;
const RING = 8;
const DELAY = 5;
const buffers = (channels) =>
  Array.from({ length: 5 }, () => new Float32Array(FRAME * channels));

class SpeechFocus extends AudioWorkletProcessor {
  constructor({ processorOptions: { channels, level } }) {
    super();
    this.n = sampleRate / 100;
    this.channels = channels;
    this.level = level;
    this.pipe = null;
    this.turn = 0;
    this.seq = 0;
    this.offset = 0;
    this.open = false;
    this.disposed = false;
    this.bypass = false;
    this.delayed = false;
    this.peak = 0;
    this.quietFrames = 0;
    this.waiting = false;
    this.slow = 0;
    this.frames = 0;
    this.playing = null;

    this.queue = Array.from({ length: RING }, () => ({
      original: new Float32Array(this.n * channels),
      seq: -1,
      audio: null,
      speech: 0,
    }));
    this.pool = buffers(channels);
    this.port.onmessage = ({ data }) => {
      if (data.type === "pipe") {
        this.waiting = false;
        if (this.pipe) {
          // A manual retry after overload keeps the audio timeline, not the
          // old worker's in-flight buffers (which might never come back).
          this.pipe.close();
          this.turn++;
          this.pool = buffers(channels);
          for (const slot of this.queue) slot.audio = null;
          this.bypass = false;
          this.slow = this.frames = 0;
        } else {
          // Already transmitting? Continue direct until a natural pause.
          this.delayed = !data.open;
        }
        this.pipe = data.pipe;
        const pipe = this.pipe;
        pipe.onmessage = (event) => {
          if (this.pipe === pipe) receive(event);
        };
        this.open = data.open;
        this.level = data.level ?? this.level;
        if (this.delayed) this.port.postMessage("active");
      }
      if (data.type === "level") {
        this.level = data.level;
        if (this.level < 2 && !this.delayed) this.port.postMessage("direct");
        if (this.level >= 2 && this.delayed) this.port.postMessage("active");
      }
      // Explicitly re-align while the mic is already open. Never replay the
      // last 50 ms of the direct path or turn on a closed gate. A fresh turn
      // starts with silence until the new render window is full.
      const apply =
        data.type === "apply" &&
        this.waiting &&
        this.open &&
        !this.delayed &&
        this.level >= 2 &&
        !this.bypass;
      if ((data.type === "send" && data.open !== this.open) || apply) {
        if (!apply) this.open = data.open;
        this.waiting = false;
        this.turn++;
        this.offset = 0;
        this.seq = 0;
        this.delayed = this.level >= 2;
        this.peak = 0;
        this.quietFrames = 0;

        this.playing = null;
        for (const slot of this.queue) {
          if (slot.audio) this.pool.push(slot.audio);
          slot.seq = -1;
          slot.audio = null;
          slot.original.fill(0);
        }
        if (apply) this.port.postMessage("active");
      }
      if (data.type === "dispose") {
        this.pipe?.close();
        this.disposed = true;
      }
    };
    const receive = ({ data: { samples, seq, turn, speech, valid } }) => {
      const tag = seq - 2;
      const slot = tag >= 0 ? this.queue[tag % RING] : null;
      if (
        this.open &&
        !this.bypass &&
        valid === true &&
        this.turn === turn &&
        slot &&
        slot.seq === tag &&
        !slot.audio &&
        Number.isFinite(speech)
      ) {
        slot.audio = samples;
        slot.speech = speech;
      } else this.pool.push(samples);
    };
  }
  submit(slot) {
    if (this.bypass || this.level < 2) return;
    const samples = this.pool.pop();
    if (!samples) return;
    for (let c = 0; c < this.channels; c++) {
      const start = c * this.n;
      if (this.n === FRAME) {
        for (let j = 0; j < FRAME; j++)
          samples[c * FRAME + j] = slot.original[start + j];
      } else {
        for (let j = 0; j < FRAME; j++) {
          const t = (j * this.n) / FRAME,
            l = Math.floor(t),
            h = Math.min(l + 1, this.n - 1);
          samples[c * FRAME + j] =
            slot.original[start + l] * (1 - (t - l)) +
            slot.original[start + h] * (t - l);
        }
      }
    }
    this.pipe.postMessage({ samples, seq: this.seq, turn: this.turn }, [
      samples.buffer,
    ]);
  }
  startFrame() {
    const tag = this.seq - DELAY;
    const slot = tag >= 0 ? this.queue[tag % RING] : null;
    if (!this.bypass && this.level >= 2 && slot && !slot.audio) this.slow++;
    if (++this.frames === 100) {
      if (this.slow >= 18) {
        this.port.postMessage("overload");
        // Continue at the exact same sample offset, even if the UI thread is
        // suspended. A stalled worker must never stop the media graph.
        this.bypass = true;
        this.pipe.close();
      }
      this.frames = 0;
      this.slow = 0;
    }
    this.playing = slot;
    // Change the playhead only when the *entire* skipped/revisited window
    // was quiet. A timeout mid-word repeats (or drops) 50 ms of live speech.
    const wantDelay = this.level >= 2;
    if (this.delayed !== wantDelay && slot && this.quietFrames >= DELAY) {
      this.delayed = wantDelay;
      this.waiting = false;
      this.port.postMessage(wantDelay ? "active" : "direct");
    } else if (
      wantDelay &&
      !this.delayed &&
      !this.waiting &&
      !this.bypass &&
      this.seq >= 200
    ) {
      this.waiting = true;
      this.port.postMessage("waiting");
    }
    const speech = slot?.speech ?? 0;
    // Blend a little time-aligned natural sound under the voice; suppress
    // the dry contribution much more between words. Never amplify the input.
    this.dry = 1;
    this.wet = 0;
    if (this.level >= 2 && slot?.audio) {
      const natural = this.level === 2 ? 0.23 : this.level === 3 ? 0.12 : 0.05;
      const quiet = this.level === 2 ? 0.08 : this.level === 3 ? 0.024 : 0.004;
      this.dry = quiet + (natural - quiet) * speech;
      this.wet = (1 - this.dry) * (this.level === 4 ? 0.46 + 0.54 * speech : 1);
    }
    this.queue[this.seq % RING].seq = this.seq;
  }
  process(inputs, outputs) {
    const src = inputs[0],
      dst = outputs[0];
    if (this.disposed) return false;
    if (!this.pipe) {
      for (let c = 0; c < dst.length; c++) {
        const source = src[c] ?? src[0];
        if (source) dst[c].set(source);
      }
      return true;
    }
    if (!this.open) return true;
    for (let k = 0; k < dst[0].length; k++) {
      if (!this.offset) this.startFrame();
      const out = this.playing;
      const input = this.queue[this.seq % RING];
      const t = (this.offset * FRAME) / this.n,
        l = Math.floor(t),
        h = Math.min(l + 1, FRAME - 1);
      for (let c = 0; c < this.channels; c++) {
        const offset = c * this.n + this.offset;
        input.original[offset] = src[c]?.[k] ?? src[0]?.[k] ?? 0;
        const raw = out?.original[offset] ?? 0;
        const wet = out?.audio;
        const y = wet
          ? (wet[c * FRAME + l] * (1 - (t - l)) +
              wet[c * FRAME + h] * (t - l)) *
              this.wet +
            raw * this.dry
          : raw;
        const direct = input.original[offset];
        this.peak = Math.max(this.peak, Math.abs(direct));
        dst[c][k] = this.delayed ? (Number.isFinite(y) ? y : raw) : direct;
      }
      if (++this.offset === this.n) {
        this.quietFrames = this.peak < 0.018 ? this.quietFrames + 1 : 0;
        this.peak = 0;
        if (out) {
          if (out.audio) this.pool.push(out.audio);
          out.audio = null;
          out.seq = -1;
        }
        this.submit(input);
        this.seq++;
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("sw-voice-focus", SpeechFocus);
