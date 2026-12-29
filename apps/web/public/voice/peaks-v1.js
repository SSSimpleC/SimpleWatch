// A stereo peak guard, not a speech processor. One linked gain for both
// channels preserves their balance. Scan the current render quantum first:
// no future audio, allocations, fixed 128-frame assumption or clock changes.
class SharedPeaks extends AudioWorkletProcessor {
  constructor() {
    super();
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
    };
    this.gain = 1;
    this.release = 1 - Math.exp(-1 / (0.065 * sampleRate));
  }
  process(inputs, outputs) {
    const input = inputs[0],
      output = outputs[0];
    if (this.done) return false;
    if (!input.length || !output.length) return true;
    let peak = 0;
    for (let c = 0; c < input.length; c++) {
      const x = input[c];
      for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    }
    const ceiling = peak > 1 ? 1 / peak : 1;
    if (this.gain === 1 && ceiling === 1) {
      for (let c = 0; c < output.length; c++)
        output[c].set(input[c] ?? input[0]);
      return true;
    }
    for (let i = 0; i < output[0].length; i++) {
      this.gain = Math.min(ceiling, this.gain + (1 - this.gain) * this.release);
      for (let c = 0; c < output.length; c++)
        output[c][i] = (input[c] ?? input[0])[i] * this.gain;
    }
    if (this.gain > 0.999999) this.gain = 1;
    return true;
  }
}
registerProcessor("sw-stereo-peaks", SharedPeaks);
