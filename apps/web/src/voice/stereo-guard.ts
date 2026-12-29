// Transparent at normal levels. Protect only absolute peaks above digital
// full scale, never normalize quiet audio, run AGC or resample PCM by hand.
const processors = new WeakMap<AudioContext, Promise<void>>();

// Protect high gains during module startup and in browsers where Worklets
// cannot run. The native shaper clamps its input to [-1,1], so provide 8×
// headroom before it. The transfer is linear up to the last 0.45 dB.
let curve: Float32Array<ArrayBuffer> | undefined;
function fallback(context: AudioContext, to: AudioNode) {
  if (!context.createWaveShaper) return { input: to, disconnect: () => {} };
  const input = context.createGain();
  const shaper = context.createWaveShaper();
  input.gain.value = 1 / 8;
  if (!curve) {
    curve = new Float32Array(8193);
    for (let i = 0; i < curve.length; i++) {
      const x = (i - 4096) / 512;
      curve[i] =
        Math.abs(x) <= 0.95
          ? x
          : Math.sign(x) *
            (0.95 + 0.05 * Math.tanh((Math.abs(x) - 0.95) / 0.05));
    }
  }
  shaper.curve = curve;
  input.connect(shaper);
  shaper.connect(to);
  return {
    input,
    disconnect() {
      input.disconnect();
      shaper.disconnect();
    },
  };
}

export function connectStereoGuard(
  context: AudioContext,
  from: AudioNode,
  to: AudioNode,
): () => void {
  let closed = false;
  let guard: AudioWorkletNode | null = null;
  const disposeGuard = () => {
    if (!guard) return;
    guard.onprocessorerror = null;
    guard.port.postMessage("stop");
    guard.port.close();
    guard.disconnect();
    guard = null;
  };
  // The native route is always available during cold starts or in engines
  // without worklets. This function exclusively owns the edge out of from.
  let reserve = fallback(context, to);
  from.connect(reserve.input);
  if (context.audioWorklet && typeof AudioWorkletNode === "function") {
    let ready = processors.get(context);
    if (!ready) {
      ready = context.audioWorklet.addModule("/voice/peaks-v1.js", {
        credentials: "omit",
      });
      processors.set(context, ready);
      void ready.catch(() => processors.delete(context));
    }
    void ready
      .then(() => {
        if (closed || context.state === "closed") return;
        guard = new AudioWorkletNode(context, "sw-stereo-peaks", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: "explicit",
        });
        guard.onprocessorerror = () => {
          if (closed || !guard) return;
          from.disconnect();
          disposeGuard();
          reserve = fallback(context, to);
          from.connect(reserve.input);
        };
        guard.connect(to);
        from.connect(guard);
        from.disconnect(reserve.input);
        reserve.disconnect();
      })
      .catch(() => {
        disposeGuard();
      });
  }
  return () => {
    closed = true;
    from.disconnect();
    reserve.disconnect();
    disposeGuard();
  };
}
