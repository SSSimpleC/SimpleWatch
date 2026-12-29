import { afterEach, expect, it, vi } from "vitest";
import { ProgramOutput } from "../src/program-output.js";

const mix = { level: 0.4, priming: false };
const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });

class Stream {
  constructor(readonly tracks: object[]) {}
  getAudioTracks() {
    return this.tracks;
  }
}

function setup(mode: "native" | "locked" | "throws") {
  function media(stream: Stream | null = null) {
    let volume = 1;
    const events = new EventTarget();
    return {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      srcObject: stream,
      hasAttribute: (key: string) => key === "src" && !stream,
      currentTime: 37,
      paused: false,
      muted: false,
      get volume() {
        return volume;
      },
      set volume(value: number) {
        if (mode === "throws") throw new Error("locked");
        if (mode === "native") volume = value;
      },
    } as unknown as HTMLVideoElement;
  }
  const gain = {
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    value: 1,
  };
  const nodes: ReturnType<typeof node>[] = [];
  const source = () => {
    const output = node();
    nodes.push(output);
    return output;
  };
  const context = {
    nodes,
    state: "running",
    currentTime: 1,
    destination: {},
    onstatechange: null as (() => void) | null,
    createGain: vi.fn(() => ({ ...node(), gain })),
    createMediaElementSource: vi.fn(source),
    createMediaStreamSource:
      vi.fn<(stream: Stream) => ReturnType<typeof node>>(source),
    close: vi.fn(() => Promise.resolve()),
    resume: vi.fn(() => {
      context.state = "running";
      return Promise.resolve();
    }),
  };
  const opened = vi.fn(function () {
    return context;
  });
  vi.stubGlobal("document", { createElement: () => media() });
  vi.stubGlobal("MediaStream", Stream);
  vi.stubGlobal("AudioContext", opened);
  const report = vi.fn();
  return {
    media,
    opened,
    context,
    gain,
    report,
    output: new ProgramOutput(report),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("uses native volume without opening a context or moving playback", () => {
  const { media, output, opened } = setup("native");
  const video = media();
  output.unlock();
  output.apply(video, mix);
  expect(video).toMatchObject({ volume: 0.4, muted: false, currentTime: 37 });
  output.apply(video, { ...mix, level: 0 });
  expect(video.muted).toBe(true);
  expect(opened).not.toHaveBeenCalled();
});

it.each(["locked", "throws"] as const)(
  "never falls back to full volume for a quiet %s mix",
  (mode) => {
    const { media, report, context, output } = setup(mode);
    const video = media();
    const quiet = { level: 0.07, priming: false };
    output.apply(video, quiet);
    expect(video).toMatchObject({ muted: true, volume: 1, currentTime: 37 });
    expect(report).toHaveBeenLastCalledWith(true);
    context.state = "suspended";
    context.resume.mockImplementation(() => Promise.resolve());
    output.unlock();
    output.apply(video, quiet);
    expect(video.muted).toBe(true);
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    context.state = "running";
    context.createMediaElementSource.mockImplementationOnce(() => {
      throw new Error("media audio unavailable");
    });
    output.apply(video, quiet);
    expect(report).toHaveBeenLastCalledWith(true);
    expect(video.muted).toBe(true);
    output.apply(video, quiet);
    expect(report).toHaveBeenLastCalledWith(false);
    expect(output.level(video)).toBe(0.07);
    expect(video.currentTime).toBe(37);
    output.dispose();
  },
);

it("can still explicitly mute or choose full native volume if Web Audio is unavailable", () => {
  const { media, output, report } = setup("locked");
  vi.stubGlobal("AudioContext", undefined);
  const video = media(new Stream([{}]));
  output.unlock();
  output.apply(video, mix);
  expect(video.muted).toBe(true);
  expect(report).toHaveBeenLastCalledWith(true);
  output.apply(video, { ...mix, level: 0 });
  expect(video.muted).toBe(true);
  expect(report).toHaveBeenLastCalledWith(false);
  output.apply(video, { ...mix, level: 1 });
  expect(video.muted).toBe(false);
  expect(report).toHaveBeenLastCalledWith(false);
});

it.each(["locked", "throws"] as const)(
  "restores %s VOD gain after priming and interruption",
  async (mode) => {
    const { media, opened, context, output, gain, report } = setup(mode);
    const video = media();
    output.apply(video, mix);
    expect(opened).not.toHaveBeenCalled();
    output.unlock();
    output.apply(video, { ...mix, priming: true });
    expect(video.muted).toBe(true);
    expect(gain.setValueAtTime).toHaveBeenCalledWith(0, 1);
    expect(output.level(video)).toBe(0);
    output.apply(video, mix);
    context.state = "interrupted";
    context.onstatechange?.();
    expect(report).toHaveBeenLastCalledWith(true);
    output.unlock();
    await Promise.resolve();
    expect(context.resume).toHaveBeenCalledOnce();
    expect(report).toHaveBeenLastCalledWith(false);
    expect(opened).toHaveBeenCalledOnce();
    expect(context.createMediaElementSource).toHaveBeenCalledOnce();
    expect(context.createGain).toHaveBeenCalledOnce();
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0.4, 1, 0.012);
    expect(video).toMatchObject({
      currentTime: 37,
      muted: false,
      paused: false,
    });
    output.release(video);
    output.apply(video, { ...mix, level: 1 });
    expect(context.createMediaElementSource).toHaveBeenCalledOnce();
    expect(context.nodes[0]?.disconnect).toHaveBeenCalledOnce();
    expect(context.nodes[0]?.connect).toHaveBeenCalledTimes(2);
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 1, 0.012);
    output.dispose();
    output.dispose();
    expect(context.close).toHaveBeenCalledOnce();
    expect(context.onstatechange).toBeNull();
  },
);

it("keeps one live audio path and detaches replaced and released tracks", () => {
  const { media, output, context } = setup("locked");
  const stream = new Stream([{}]);
  const video = media(stream);
  output.unlock();
  output.apply(video, mix);
  output.apply(video, { ...mix, level: 1 });
  expect(video.muted).toBe(true);
  expect(output.level(video)).toBe(1);
  const sources = context.createMediaStreamSource.mock;
  expect(sources.calls).toHaveLength(1);
  expect(sources.calls[0]?.[0].tracks[0]).toBe(stream.tracks[0]);
  stream.tracks[0] = {};
  output.apply(video, mix);
  expect(sources.calls).toHaveLength(2);
  expect(context.nodes[0]?.disconnect).toHaveBeenCalledOnce();
  expect(context.createMediaElementSource).not.toHaveBeenCalled();
  output.release(video);
  context.onstatechange?.();
  expect(context.nodes[1]?.disconnect).toHaveBeenCalledOnce();
  expect(sources.calls).toHaveLength(2);
  expect(video).toMatchObject({ currentTime: 37, muted: true });
  output.dispose();
});

it("silences paused live Web Audio and restores the latest mix on playback", () => {
  const { media, output, context, gain } = setup("locked");
  const video = media(new Stream([{}]));
  Object.assign(video, { paused: true });
  output.unlock();
  output.apply(video, mix);
  expect(output.level(video)).toBe(0);
  expect(gain.setTargetAtTime).not.toHaveBeenCalled();
  Object.assign(video, { paused: false });
  video.dispatchEvent(new Event("playing"));
  expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0.4, 1, 0.012);
  Object.assign(video, { paused: true });
  video.dispatchEvent(new Event("pause"));
  expect(gain.setValueAtTime).toHaveBeenCalledTimes(2);
  expect(gain.setValueAtTime).toHaveBeenLastCalledWith(0, 1);
  output.apply(video, { ...mix, level: 0.7 });
  context.onstatechange?.();
  expect(gain.setTargetAtTime).toHaveBeenCalledOnce();
  Object.assign(video, { paused: false });
  video.dispatchEvent(new Event("playing"));
  expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0.7, 1, 0.012);
  expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
  expect(video.muted).toBe(true);
  output.release(video);
  const next = media(new Stream([{}]));
  output.apply(next, mix);
  gain.cancelScheduledValues.mockClear();
  video.dispatchEvent(new Event("playing"));
  video.dispatchEvent(new Event("pause"));
  expect(gain.cancelScheduledValues).not.toHaveBeenCalled();
  output.dispose();
});

it("compares live audio outputs without touching playback, another stream, or the user's level", async () => {
  const { media, output, context, opened } = setup("native");
  const stream = new Stream([{}]);
  const video = media(stream);
  output.unlock();
  output.apply(video, mix);
  expect(opened).not.toHaveBeenCalled();
  expect(await output.selectLiveOutput(video, true)).toBe(true);
  expect(video).toMatchObject({
    muted: true,
    currentTime: 37,
    srcObject: stream,
  });
  expect(output.liveOutput).toBe("web-audio");
  expect(video.volume).toBe(0);
  video.muted = false;
  video.dispatchEvent(new Event("volumechange"));
  expect(video.muted).toBe(true);
  expect(output.level(video)).toBe(0.4);
  expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
  output.apply(video, { level: 0, priming: false });
  expect(await output.selectLiveOutput(video, false)).toBe(true);
  expect(video.muted).toBe(true);
  expect(context.nodes[0]?.disconnect).toHaveBeenCalledOnce();
  expect(output.liveOutput).toBe("native");
  output.apply(video, mix);
  video.dispatchEvent(new Event("volumechange"));
  expect(video).toMatchObject({
    volume: 0.4,
    muted: false,
    currentTime: 37,
    srcObject: stream,
  });
  context.createMediaStreamSource.mockImplementationOnce(() => {
    throw Error("unavailable");
  });
  expect(await output.selectLiveOutput(video, true)).toBe(false);
  expect(video.muted).toBe(false);
  expect(output.liveOutput).toBe("native");
  output.release(video);
  expect(output.liveOutput).toBeNull();
  const vod = media();
  output.apply(vod, mix);
  expect(await output.selectLiveOutput(vod, true)).toBe(false);
  expect(await output.selectLiveOutput(video, true)).toBe(false);
  expect(context.createMediaElementSource).not.toHaveBeenCalled();
  output.dispose();
});

it("ignores a late context resume after the listener exited live playback", async () => {
  const { media, output, context } = setup("native");
  const video = media(new Stream([{}]));
  output.apply(video, mix);
  context.state = "suspended";
  const switching = output.selectLiveOutput(video, true);
  output.release(video);
  expect(await switching).toBe(false);
  expect(context.createMediaStreamSource).not.toHaveBeenCalled();
  expect(video.muted).toBe(false);
  output.dispose();
});

it("expires an unfulfilled live resume and keeps the previous route", async () => {
  vi.useFakeTimers();
  try {
    const { media, output, context } = setup("native");
    const video = media(new Stream([{}]));
    output.apply(video, mix);
    context.state = "suspended";
    context.resume.mockImplementationOnce(() => new Promise<void>(() => {}));
    const attempt = output.selectLiveOutput(video, true);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await attempt).toBe(false);
    expect(video.muted).toBe(false);
    expect(output.liveOutput).toBe("native");
    output.dispose();
  } finally {
    vi.useRealTimers();
  }
});
