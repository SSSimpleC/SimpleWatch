import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { SpeechLine } from "../src/voice/speech-line.js";

const voice = new URL("../public/voice/", import.meta.url);
const worklet = readFileSync(new URL("focus-v1.js", voice), "utf8");

type Job = { seq: number; turn: number; samples: Float32Array };
type Reply = Job & { speech: number; valid: boolean };

function port<T>() {
  return {
    onmessage: null as null | ((event: { data: unknown }) => void),
    postMessage: vi.fn<(message: T, transfer?: ArrayBufferLike[]) => void>(),
    close: vi.fn(),
  };
}

function focus(sampleRate: number, channels: number) {
  const control = port<string>();
  const pipe = port<Job>();
  type Processor = {
    process(input: Float32Array[][], output: Float32Array[][]): boolean;
  };
  const ProcessorClass = runInNewContext(worklet, {
    sampleRate,
    AudioWorkletProcessor: class {
      port = control;
    },
    registerProcessor: (name: string, ctor: unknown) => {
      expect(name).toBe("sw-voice-focus");
      return ctor;
    },
  }) as new (options: {
    processorOptions: { channels: number; level: number };
  }) => Processor;
  const processor = new ProcessorClass({
    processorOptions: { channels, level: 3 },
  });
  control.onmessage!({ data: { type: "pipe", pipe, open: true } });
  return {
    pipe,
    control,
    send: (open: boolean) =>
      control.onmessage!({ data: { type: "send", open } }),
    render(input: Float32Array[]) {
      const output = input.map((x) => new Float32Array(x.length));
      processor.process([input], [output]);
      return output;
    },
    reply(index: number, valid = true) {
      const [job] = pipe.postMessage.mock.calls[index]!;
      job.samples.fill(-0.5);
      pipe.onmessage!({ data: { ...job, valid, speech: 1 } });
    },
  };
}

describe("speech focus render thread", () => {
  it.each([44100, 48000])(
    "keeps a noisy direct mic live until an explicit break, never repeating old samples at %i Hz",
    (rate) => {
      const audio = focus(rate, 1);
      const render = (value: number) =>
        audio.render([new Float32Array(rate / 100).fill(value)])[0]!;
      const apply = () => audio.control.onmessage!({ data: { type: "apply" } });
      for (let i = 0; i < 236; i++) {
        if (i === 199) apply();
        expect(render(0.125).every((x) => x === 0.125)).toBe(true);
        if (i !== 235) audio.reply(i);
      }
      expect(audio.control.postMessage.mock.calls).toEqual([["waiting"]]);
      apply();
      apply();
      audio.reply(235); // late result from before the handoff
      for (let i = 0; i < 5; i++)
        expect(render(0.25).every((x) => x === 0)).toBe(true);
      expect(render(0.375).every((x) => x === 0.25)).toBe(true);
      expect(audio.control.postMessage.mock.calls).toEqual([
        ["waiting"],
        ["active"],
      ]);
      audio.send(false);
      apply();
      expect(render(0.5).every((x) => x === 0)).toBe(true);
      expect(audio.control.postMessage).toHaveBeenCalledTimes(2);
    },
  );

  it("still takes the next natural pause after an extended wait, ignoring stale apply", () => {
    const audio = focus(48000, 1);
    for (let i = 0; i < 207; i++) {
      audio.render([new Float32Array(480).fill(i < 202 ? 0.32 : 0)]);
      audio.reply(i);
    }
    expect(audio.control.postMessage.mock.calls).toEqual([["waiting"]]);
    audio.render([new Float32Array(480)]);
    audio.control.onmessage!({ data: { type: "apply" } });
    expect(audio.control.postMessage.mock.calls).toEqual([
      ["waiting"],
      ["active"],
    ]);
  });

  it.each([44100, 48000])(
    "measures the 50 ms PTT tail discarded by immediate release at %i Hz",
    (rate) => {
      const audio = focus(rate, 1);
      const direct = focus(rate, 1);
      direct.control.onmessage!({ data: { type: "level", level: 1 } });
      for (const duration of [30, 50, 80, 100, 200]) {
        const input = new Float32Array((rate * duration) / 1000).fill(0.5);
        direct.send(true);
        expect(direct.render([input])[0]!.every((x) => x === 0.5)).toBe(true);
        direct.send(false);
        audio.send(false);
        audio.send(true);
        const sent = audio.render([input])[0]!;
        audio.send(false);
        expect(sent.filter((x) => x !== 0).length).toBe(
          Math.max(0, input.length - rate / 20),
        );
        expect(audio.render([input])[0]!.every((x) => x === 0)).toBe(true);
      }
    },
  );

  it.each([44100, 48000])(
    "waits for a full pause in both directions without replaying or skipping a word at %i Hz",
    (rate) => {
      const audio = focus(rate, 1);
      const frame = (value: number) => new Float32Array(rate / 100).fill(value);
      const render = (value: number) => audio.render([frame(value)])[0]!;
      // A long utterance must not trigger the old 950 ms forced handoff.
      for (let i = 0; i < 110; i++) {
        const value = 0.1 + i / 1000;
        expect(render(value).every((x) => x === Math.fround(value))).toBe(true);
        audio.reply(i);
      }
      for (let i = 0; i < 5; i++) {
        expect(render(0).every((x) => x === 0)).toBe(true);
        audio.reply(110 + i);
      }
      expect(audio.control.postMessage).not.toHaveBeenCalled();
      for (let i = 0; i < 5; i++) {
        // Our synthetic worker always returns a negative marker.
        expect(render(0.3 + i / 100).every((x) => x < 0)).toBe(true);
        audio.reply(115 + i);
      }
      expect(audio.control.postMessage.mock.calls).toEqual([["active"]]);
      audio.control.onmessage!({ data: { type: "level", level: 1 } });
      for (let i = 0; i < 5; i++) {
        const value = Math.fround(0.3 + i / 100);
        expect(render(0).every((x) => x === value)).toBe(true);
      }
      expect(audio.control.postMessage).toHaveBeenCalledOnce();
      expect(render(0.5).every((x) => x === 0.5)).toBe(true);
      expect(audio.control.postMessage.mock.calls.at(-1)).toEqual(["direct"]);
      expect(audio.pipe.postMessage).toHaveBeenCalledTimes(120);
    },
  );

  it("restarts only on a new pipe after overload, without resetting the dry delay", () => {
    const audio = focus(48000, 1);
    audio.send(false);
    audio.send(true);
    audio.render([new Float32Array(105 * 480).fill(0.25)]);
    expect(audio.control.postMessage.mock.calls).toEqual([["overload"]]);
    const next = port<Job>();
    audio.control.onmessage!({
      data: { type: "pipe", open: true, level: 4, pipe: next },
    });
    audio.reply(2); // Stale worker.
    const samples = audio.render([new Float32Array(5 * 480).fill(0.5)])[0]!;
    expect(samples.every((x) => x === 0.25)).toBe(true);
    expect(next.postMessage).toHaveBeenCalledTimes(5);
    expect(next.postMessage.mock.calls[0]![0].seq).toBe(105);
    expect(audio.control.postMessage.mock.calls.at(-1)).toEqual(["active"]);
  });

  it.each([
    [44100, 1],
    [44100, 2],
    [48000, 1],
    [48000, 2],
  ])(
    "keeps dry audio sample-aligned across late results and overload at %i Hz / %i ch",
    (rate, channels) => {
      const audio = focus(rate, channels);
      const delay = rate / 20;
      const input = Array.from({ length: channels }, (_, c) =>
        Float32Array.from(
          { length: 420 * 128 },
          (_, i) => ((c ? -1 : 1) * (i + 1)) / 65536,
        ),
      );
      const output = input.map((x) => new Float32Array(x.length));
      const head = input.map((x) => x.subarray(0, 128));
      expect(audio.render(head)).toEqual(head); // Initial direct handoff.
      audio.send(false);
      audio.send(true);
      for (let i = 0; i < input[0]!.length; i += 128) {
        if (i === Math.ceil(delay / 128) * 128) {
          const samples = audio.pipe.postMessage.mock.calls[2]![0].samples;
          expect(samples.length).toBe(480 * channels);
          if (channels === 2) expect(samples[480]).toBeLessThan(0);
          audio.reply(2); // Frame 0 is already playing dry.
        }
        const block = audio.render(input.map((x) => x.subarray(i, i + 128)));
        block.forEach((x, c) => output[c]!.set(x, i));
      }
      expect(audio.control.postMessage.mock.calls).toEqual([["overload"]]);
      expect(audio.pipe.close).toHaveBeenCalledOnce();
      output.forEach((x, c) => {
        expect(x.subarray(0, delay).every((v) => v === 0)).toBe(true);
        expect(x.subarray(delay).every((v, i) => v === input[c]![i])).toBe(
          true,
        );
      });
    },
  );

  it("clears queued and partial frames on mute and rejects stale replies after PTT reopens", () => {
    const audio = focus(48000, 1);
    const render = (n: number, value: number) =>
      audio.render([new Float32Array(n).fill(value)])[0]!;
    render(4 * 480 + 128, 0.75);
    audio.reply(2);
    audio.send(false);
    expect(render(480, 0.75).every((v) => v === 0)).toBe(true);
    expect(audio.pipe.postMessage).toHaveBeenCalledTimes(4);
    audio.send(true);
    expect(render(2 * 480, 0.25).every((v) => v === 0)).toBe(true);
    audio.reply(3); // Old turn, same slot number as the new turn.
    for (let i = 0; i < 3; i++) {
      expect(render(480, 0.25).every((v) => v === 0)).toBe(true);
      audio.reply(6 + i, i === 2); // Two unusable replies must return their buffers.
    }
    expect(render(2 * 480, 0.25).every((v) => v === 0.25)).toBe(true);
    expect(render(480, 0.25).every((v) => v < 0)).toBe(true);
  });
});

describe("speech line control", () => {
  it("retries overload only on a new user selection and detaches only after direct audio is ready", async () => {
    const control = port<unknown>();
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const target = {} as AudioNode;
    const states: string[] = [];
    const stop = vi.fn();
    vi.stubGlobal(
      "AudioWorkletNode",
      class {
        port = control;
        disconnect = vi.fn();
        connect = vi.fn();
      },
    );
    vi.stubGlobal(
      "Worker",
      class {
        terminate = stop;
        onmessage?: (event: { data: string }) => void;
        postMessage() {
          this.onmessage?.({ data: "ready" });
        }
      },
    );
    vi.stubGlobal(
      "MessageChannel",
      class {
        port1 = port<unknown>();
        port2 = port<unknown>();
      },
    );
    const line = new SpeechLine(
      {
        audioWorklet: { addModule: async () => {} },
        sampleRate: 48000,
      } as unknown as AudioContext,
      source as unknown as AudioNode,
      target,
      1,
      (state) => states.push(state),
    );
    try {
      line.setOpen(true);
      line.setLevel(2);
      await vi.waitFor(() =>
        expect(control.postMessage).toHaveBeenCalledOnce(),
      );
      expect(states).toEqual(["loading"]);
      control.onmessage!({ data: "active" });
      control.onmessage!({ data: "overload" });
      line.setLevel(2);
      expect(stop).toHaveBeenCalledOnce();
      expect(states).toEqual(["loading", "active", "fallback"]);
      line.setLevel(3);
      await vi.waitFor(() =>
        expect(control.postMessage).toHaveBeenCalledTimes(2),
      );
      expect(control.postMessage.mock.calls[1]![0]).toMatchObject({
        type: "pipe",
        level: 3,
        open: true,
      });
      control.onmessage!({ data: "active" });
      line.setLevel(1);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(source.disconnect).toHaveBeenCalledOnce();
      control.onmessage!({ data: "direct" });
      expect(source.disconnect).toHaveBeenCalledTimes(2);
      expect(source.connect.mock.calls.at(-1)).toEqual([target]);
      expect(states.slice(-3)).toEqual(["loading", "active", "system"]);
    } finally {
      line.dispose();
      vi.unstubAllGlobals();
    }
  });
});

// Bundle the real ESM worker and its local RNNoise imports for the isolated VM.
const origin = "https://voice.invalid/voice/";
const worker = buildSync({
  entryPoints: [fileURLToPath(new URL("isolate-v1.js", voice))],
  bundle: true,
  write: false,
  external: ["node:fs"],
  define: { "import.meta.url": JSON.stringify(origin + "isolate-v1.js") },
}).outputFiles[0]!.text;

async function isolate(...responses: (Uint8Array | Error | null)[]) {
  const pipe = port<Reply>();
  const self = port<string>();
  const fetch = vi.fn<(url: URL, init: RequestInit) => Promise<unknown>>(() => {
    const body = responses.shift();
    if (body === undefined)
      return Promise.reject(new Error("Unexpected fetch"));
    if (body instanceof Error) return Promise.reject(body);
    if (body === null) return Promise.resolve({ ok: false });
    return Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(body.buffer),
    });
  });
  const done = new Promise<string>((resolve) => {
    self.postMessage.mockImplementation(resolve);
  });
  runInNewContext(worker, { self, URL, crypto: webcrypto, fetch });
  self.onmessage!({ data: { channels: 2, pipe } });
  const status = await done;
  return { pipe, fetch, self, status };
}

function request(cache: string) {
  return [
    origin + "rnnoise-0.8.3/rnnoise.bin",
    { credentials: "omit", mode: "same-origin", redirect: "error", cache },
  ];
}

describe("speech isolation worker", () => {
  const corrupt = new Uint8Array([1, 2, 3]);
  it("retries a stale fingerprint locally, then returns both warmup buffers after each gap or turn", async () => {
    const weights = new Uint8Array(
      readFileSync(new URL("rnnoise-0.8.3/rnnoise.bin", voice)),
    );
    const { pipe, fetch, self, status } = await isolate(corrupt, weights);
    expect(status).toBe("ready");
    for (const base of [0, 6, 9]) {
      for (let i = 0; i < 3; i++) {
        const seq = base + i;
        const turn = base === 9 ? 2 : 1;
        const samples = Float32Array.from(
          { length: 960 },
          (_, j) => Math.sin(j / 20) / 4,
        );
        pipe.onmessage!({ data: { seq, turn, samples } });
        const [reply, transfer] = pipe.postMessage.mock.calls.at(-1)!;
        expect(reply).toMatchObject({ seq, turn, valid: i === 2 });
        expect(reply.samples).toBe(samples);
        expect(transfer?.[0]).toBe(samples.buffer);
        expect(Number.isFinite(reply.speech)).toBe(true);
        expect(samples.every(Number.isFinite)).toBe(true);
      }
    }
    expect(self.postMessage.mock.calls).toEqual([["ready"]]);
    expect(fetch.mock.calls.map(([url, init]) => [url.href, init])).toEqual([
      request("force-cache"),
      request("reload"),
    ]);
  });

  it.each([
    { failure: "network", responses: [new Error("offline")] },
    { failure: "HTTP", responses: [null] },
    { failure: "persistent mismatch", responses: [corrupt, corrupt] },
  ])(
    "fails closed on $failure without uploading audio or retrying indefinitely",
    async ({ responses }) => {
      const { pipe, fetch, self, status } = await isolate(...responses);
      expect(status).toBe("failed");
      expect(self.postMessage.mock.calls).toEqual([["failed"]]);
      expect(pipe.onmessage).toBeNull();
      expect(pipe.postMessage).not.toHaveBeenCalled();
      expect(fetch.mock.calls.map(([url, init]) => [url.href, init])).toEqual(
        [request("force-cache"), request("reload")].slice(0, responses.length),
      );
    },
  );
});
