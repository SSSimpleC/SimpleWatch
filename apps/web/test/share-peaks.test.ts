import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const script = readFileSync(
  new URL("../public/voice/peaks-v1.js", import.meta.url),
  "utf8",
);
function renderer(sampleRate: number) {
  const port = { onmessage: null as null | (() => void) };
  type Processor = {
    process(input: Float32Array[][], output: Float32Array[][]): boolean;
  };
  const Guard = runInNewContext(script, {
    sampleRate,
    AudioWorkletProcessor: class {
      port = port;
    },
    registerProcessor: (name: string, ctor: unknown) => {
      expect(name).toBe("sw-stereo-peaks");
      return ctor;
    },
  }) as new () => Processor;
  const guard = new Guard();
  return { guard, port };
}

it.each([44100, 48000])(
  "preserves quiet and full-scale stereo PCM exactly at %i Hz with variable render quanta",
  (rate) => {
    const { guard, port } = renderer(rate);
    let t = 0;
    for (const length of [128, 64, 256, 99, 512]) {
      const input = [41, 1601].map((hz) =>
        Float32Array.from({ length }, (_, i) =>
          Math.sin((2 * Math.PI * hz * (t + i)) / rate),
        ),
      );
      const output = input.map(() => new Float32Array(length));
      expect(guard.process([input], [output])).toBe(true);
      expect(output).toEqual(input);
      t += length;
    }
    port.onmessage?.();
    expect(guard.process([[]], [[]])).toBe(false);
  },
);

it("limits simultaneous 200% gains together, releases smoothly and keeps silence digital", () => {
  const { guard } = renderer(48000);
  const render = (x: number) => {
    const input = [
      new Float32Array(128).fill(x),
      new Float32Array(128).fill(-x / 8),
    ];
    const left = new Float32Array(128),
      right = new Float32Array(128);
    guard.process([input], [[left, right]]);
    for (let i = 0; i < left.length; i++) {
      expect(Math.abs(left[i]!)).toBeLessThanOrEqual(1);
      expect(right[i]).toBeCloseTo(-left[i]! / 8, 6);
    }
    return left;
  };
  expect(render(4)[0]).toBe(1);
  const tail = render(0.5);
  expect(tail[0]!).toBeLessThan(0.14);
  expect(tail[127]!).toBeGreaterThan(tail[0]!);
  expect(render(0)).toEqual(new Float32Array(128));
});
