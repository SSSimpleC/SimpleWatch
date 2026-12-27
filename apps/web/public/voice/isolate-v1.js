// One short-lived worker per open microphone. No audio leaves this MessagePort.
// This is CPU work; running a full inference on the Web Audio render thread
// would stall all speakers and the level meters on a slower handset.
import { create, model, FRAME } from "./rnnoise-0.8.3/rnnoise.js";

const fingerprint =
  "1ad07b428be34c74d9678d05b3c387b73ccf0e6203a1a5f9ce58689b30b303c8";
const frames = (channels) =>
  Array.from({ length: channels }, () => new Float32Array(FRAME));

async function loadModel(cache) {
  const response = await fetch(
    new URL("./rnnoise-0.8.3/rnnoise.bin", import.meta.url),
    {
      credentials: "omit",
      mode: "same-origin",
      redirect: "error",
      cache,
    },
  );
  if (!response.ok) throw new Error("Model unavailable");
  const weights = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", weights));
  if (
    Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("") !==
    fingerprint
  ) {
    if (cache === "force-cache") return loadModel("reload");
    throw new Error("Model mismatch");
  }
  return weights;
}

async function start({ channels, pipe }) {
  const weights = await loadModel("force-cache");
  const net = model(weights, { simd: false });
  const scratch = frames(channels);
  const output = frames(channels);
  const warm = create(net);
  for (let i = 0; i < FRAME; i++) scratch[0][i] = Math.sin(i * 0.06) * 2200;
  for (let i = 0; i < 20; i++) warm.run(scratch[0], output[0]);
  let states = [];
  let epoch = -1;
  let last = -1;
  let warming = 0;
  let speech = 0;
  pipe.onmessage = ({ data }) => {
    const { samples, seq, turn } = data;
    // Reset both the model and the overlap history after a mute or dropped
    // input. Delayed audio from an earlier push-to-talk turn is never reused.
    if (turn !== epoch || seq !== last + 1) {
      states = Array.from({ length: channels }, () => create(net));
      speech = 0;
      epoch = turn;
      warming = 2;
    }
    last = seq;
    let probability = 0;
    for (let c = 0; c < channels; c++) {
      for (let j = 0; j < FRAME; j++)
        scratch[c][j] = samples[c * FRAME + j] * 32768;
      states[c].run(scratch[c], output[c]);
      probability = Math.max(probability, states[c].voice[0]);
      for (let j = 0; j < FRAME; j++)
        samples[c * FRAME + j] = output[c][j] / 32768;
    }
    // One linked envelope for both channels. Fast attack, hold consonants and
    // word endings for ~150ms. Never simply gate low-level speech to zero.
    speech = Math.max(Math.min(1, probability * 2.3), speech * 0.935);
    // The first two results after *each* discontinuity are zero-padded
    // analysis history. Give the buffer back but never render these frames.
    const valid = warming === 0;
    if (warming) warming--;
    pipe.postMessage({ samples, seq, turn, speech, valid }, [samples.buffer]);
  };
  self.postMessage("ready");
}
self.onmessage = ({ data }) => {
  self.onmessage = null;
  start(data).catch(() => self.postMessage("failed"));
};
