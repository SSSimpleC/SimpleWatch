import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioPreferences } from "../src/preferences.js";
import { waitForVoiceOwnerRelease } from "../src/voice-owner-lifecycle.js";
import { LocalMicCheck, type MicCheckState } from "../src/voice/local-check.js";
import { VoiceTabCoordinator } from "../src/voice/tab-coordinator.js";
import {
  FakeAudioContext,
  FakeAudioElement,
  FakeAudioNode,
  FakeMediaStream,
  FakeMediaTrack,
  installVoiceBrowser,
} from "./voice-fakes.js";

class CheckRecorder extends FakeAudioNode {
  readonly port = {
    onmessage: null as ((event: { data: Float32Array[] }) => void) | null,
    postMessage: vi.fn(),
    close: vi.fn(),
  };
  constructor(ctx: CheckContext) {
    super();
    ctx.recorder = this;
  }
}

class CheckContext extends FakeAudioContext {
  readonly sampleRate: number = 48_000;
  readonly audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
  recorder!: CheckRecorder;
  readonly player = Object.assign(new FakeAudioNode(), {
    start: vi.fn(),
    stop: vi.fn(),
    buffer: null as AudioBuffer | null,
  });
  createBuffer(numberOfChannels: number, length: number) {
    const data = Array.from(
      { length: numberOfChannels },
      () => new Float32Array(length),
    );
    return { numberOfChannels, getChannelData: (i: number) => data[i] };
  }
  createBufferSource() {
    return this.player;
  }
}

const account = "voice-check";
let browser: ReturnType<typeof installVoiceBrowser>;
let check: LocalMicCheck;
let track: FakeMediaTrack;
let states: MicCheckState[];

beforeEach(() => {
  vi.useFakeTimers();
  browser = installVoiceBrowser();
  browser.window.AudioContext = CheckContext;
  vi.stubGlobal("AudioContext", CheckContext);
  vi.stubGlobal("AudioWorkletNode", CheckRecorder);
  for (const name of ["fetch", "WebSocket", "RTCPeerConnection"])
    vi.stubGlobal(name, vi.fn());
  states = [];
  track = new FakeMediaTrack();
  browser.mediaDevices.getUserMedia.mockResolvedValue(
    new FakeMediaStream([track]),
  );
  check = new LocalMicCheck(
    account,
    { ...createDefaultAudioPreferences(), mode: "original" },
    (state) => states.push(state),
  );
});

afterEach(async () => {
  check.stop();
  await waitForVoiceOwnerRelease(account);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function record() {
  await check.start();
  expect(states.at(-1)?.step).toBe("recording");
  expect(track.readyState).toBe("live");
  return FakeAudioContext.instances[0] as CheckContext;
}

describe("local microphone check", () => {
  it("uses the raw microphone for system processing, with no extra capture or local denoiser", async () => {
    Object.assign(browser.mediaDevices, {
      getSupportedConstraints: () => ({ voiceIsolation: true }),
    });
    Object.assign(track, {
      getCapabilities: () => ({ echoCancellation: [true, "all"] }),
      applyConstraints: vi.fn(() => {
        Object.assign(track.settings, {
          echoCancellation: "all",
          voiceIsolation: true,
          autoGainControl: false,
        });
        return Promise.resolve();
      }),
    });
    check = new LocalMicCheck(
      account,
      {
        ...createDefaultAudioPreferences(),
        mode: "system",
        noiseLevel: 4,
        inputDeviceId: "mic-one",
      },
      (state) => states.push(state),
    );
    const ctx = await record();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledExactlyOnceWith({
      video: false,
      audio: {
        deviceId: { exact: "mic-one" },
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: true,
        channelCount: { ideal: 1 },
        voiceIsolation: { ideal: true },
      },
    });
    expect(ctx.audioWorklet.addModule).toHaveBeenCalledOnce();
    ctx.recorder.port.onmessage?.({
      data: [new Float32Array(ctx.sampleRate * 4)],
    });
    const inputProcessing = {
      echoCancellation: "all",
      voiceIsolation: true,
      noiseSuppression: null,
      autoGainControl: false,
    };
    expect(states.at(-1)).toMatchObject({
      step: "saved",
      inputProcessing,
      fallback: false,
    });
    check.play();
    expect(states.at(-1)).toMatchObject({ step: "playing", inputProcessing });
    expect(track.readyState).toBe("ended");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels an in-flight system upgrade without reopening or recording", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const applyConstraints = vi.fn(() => pending);
    Object.assign(track, {
      getCapabilities: () => ({ echoCancellation: [true, "all"] }),
      applyConstraints,
    });
    check = new LocalMicCheck(
      account,
      { ...createDefaultAudioPreferences(), mode: "system" },
      (state) => states.push(state),
    );
    const opening = check.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(applyConstraints).toHaveBeenCalledOnce();
    check.stop();
    expect(track.readyState).toBe("ended");
    finish();
    await opening;
    expect(states.map((s) => s.step)).toEqual([
      "permission",
      "warming",
      "idle",
    ]);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("does not capture on construction or play, and refuses an occupied voice lock", async () => {
    check.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    const yieldVoice = vi.fn(() => Promise.resolve());
    const owner = new VoiceTabCoordinator(account, yieldVoice);
    try {
      expect(await owner.acquire()).toBe(true);
      await check.start();
      expect(states.at(-1)?.step).toBe("error");
      expect(yieldVoice).not.toHaveBeenCalled();
      expect(owner.owned).toBe(true);
      expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    } finally {
      await owner.dispose();
    }
  });

  it.each(["cancel", "timeout"])("late permission: %s", async (action) => {
    let grant!: (stream: FakeMediaStream) => void;
    browser.mediaDevices.getUserMedia.mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const opening = check.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    if (action === "cancel") check.stop();
    else await vi.advanceTimersByTimeAsync(30_000);
    await waitForVoiceOwnerRelease(account);
    expect(browser.locks.held.size).toBe(0);
    expect(FakeAudioContext.instances[0]?.state).toBe("closed");
    const extra = new FakeMediaTrack();
    grant(new FakeMediaStream([track, extra]));
    await opening;
    expect(track.stop).toHaveBeenCalledOnce();
    expect(extra.stop).toHaveBeenCalledOnce();
    expect(states.map((s) => s.step)).toEqual([
      "permission",
      action === "cancel" ? "idle" : "error",
    ]);
  });

  it.each(["cancel", "timeout"])("active recording: %s", async (action) => {
    const ctx = await record();
    if (action === "cancel") check.stop();
    else await vi.advanceTimersByTimeAsync(6_000);
    expect(states.at(-1)?.step).toBe(action === "cancel" ? "idle" : "error");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ctx.destinations[0]?.stream.tracks[0]?.readyState).toBe("ended");
    expect(ctx.recorder.port.close).toHaveBeenCalledOnce();
    expect(ctx.recorder.port.onmessage).toBeNull();
    expect(ctx.recorder.disconnect).toHaveBeenCalledOnce();
    expect(ctx.state).toBe("closed");
    await waitForVoiceOwnerRelease(account);
    expect(browser.locks.held.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires an unplayed clip and releases the voice lock", async () => {
    const ctx = await record();
    const samples = new Float32Array(ctx.sampleRate * 4);
    ctx.recorder.port.onmessage?.({ data: [samples] });
    expect(states.at(-1)).toMatchObject({ step: "saved", quiet: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await waitForVoiceOwnerRelease(account);
    check.play();
    expect(states.at(-1)?.step).toBe("idle");
    expect(ctx.player.start).not.toHaveBeenCalled();
    expect(ctx.state).toBe("closed");
    expect(browser.locks.held.size).toBe(0);
  });

  it("finishes a listen started at the end of the idle window, even if output later hangs", async () => {
    const ctx = await record();
    ctx.recorder.port.onmessage?.({
      data: [new Float32Array(ctx.sampleRate * 4)],
    });
    await vi.advanceTimersByTimeAsync(59_000);
    check.play();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(states.at(-1)?.step).toBe("playing");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ctx.state).toBe("closed");
  });

  it.each([true, false])(
    "checks foreground after a system permission sheet: %s",
    async (foreground) => {
      let active = true;
      Object.assign(browser.document, { hasFocus: () => active });
      browser.mediaDevices.getUserMedia.mockImplementationOnce(() => {
        active = false;
        check.blur();
        active = foreground;
        return Promise.resolve(new FakeMediaStream([track]));
      });
      await check.start();
      expect(states.at(-1)?.step).toBe(foreground ? "recording" : "error");
      if (foreground) check.blur();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it.each(["mic-two", ""])(
    "stops before recording a mismatched or unverified muted selection: %s",
    async (deviceId) => {
      track = new FakeMediaTrack({ deviceId });
      browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
        new FakeMediaStream([track]),
      );
      check = new LocalMicCheck(
        account,
        {
          ...createDefaultAudioPreferences(),
          mode: "original",
          inputDeviceId: "mic-one",
          microphoneGains: { "mic-one": deviceId ? 120 : 0 },
        },
        (state) => states.push(state),
      );
      await check.start();
      const result = states.at(-1);
      expect(result?.step).toBe("error");
      if (result?.step === "error")
        expect(result.message).toContain(deviceId ? "不一致" : "0%");
      expect(track.stop).toHaveBeenCalledOnce();
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
      expect(FakeAudioContext.instances[0]!.destinations).toHaveLength(0);
    },
  );

  it("rechecks an exact selection when a concrete ID appears during warm-up", async () => {
    vi.spyOn(track, "getSettings")
      .mockReturnValueOnce({})
      .mockReturnValue({ deviceId: "mic-two" });
    check = new LocalMicCheck(
      account,
      {
        ...createDefaultAudioPreferences(),
        mode: "original",
        inputDeviceId: "mic-one",
      },
      (state) => states.push(state),
    );
    await check.start();
    expect(states.at(-1)?.step).toBe("error");
    expect(states.some((state) => state.step === "recording")).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("never borrows another device's gain for an anonymous input", async () => {
    track = new FakeMediaTrack({ channelCount: 1, groupId: "usb" });
    Object.assign(browser.mediaDevices, { enumerateDevices: undefined });
    browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
      new FakeMediaStream([track]),
    );
    check = new LocalMicCheck(
      account,
      {
        ...createDefaultAudioPreferences(),
        mode: "original",
        inputDeviceId: "mic-one",
        microphoneGains: { "mic-one": 180 },
      },
      (state) => states.push(state),
    );
    const ctx = await record();
    expect(ctx.gains[2]!.gain.value).toBe(1);
    ctx.recorder.port.onmessage?.({
      data: [new Float32Array(ctx.sampleRate * 4)],
    });
    expect(states.at(-1)).toMatchObject({ step: "saved", anonymous: true });
  });

  it("checks stereo devices through the same mono path at the local graph rate", async () => {
    class DeviceContext extends CheckContext {
      override readonly sampleRate = 44_100;
    }
    browser.window.AudioContext = DeviceContext;
    vi.stubGlobal("AudioContext", DeviceContext);
    Object.assign(track.settings, { channelCount: 2, sampleRate: 48_000 });
    const ctx = await record();
    expect(ctx.sampleRate).toBe(44_100);
    expect(ctx.destinations[0]).toMatchObject({
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    ctx.recorder.port.onmessage?.({
      data: [new Float32Array(ctx.sampleRate * 4).fill(0.1)],
    });
    expect(states.at(-1)?.step).toBe("saved");
    check.play();
    expect(ctx.player.buffer?.numberOfChannels).toBe(1);
    expect(ctx.player.buffer?.getChannelData(0)).toHaveLength(44_100 * 4);
  });

  it("stops capture before local playback and wipes the in-memory recording on close", async () => {
    const ctx = await record();
    const samples = new Float32Array(ctx.sampleRate * 4).fill(0.25);
    ctx.recorder.port.onmessage?.({ data: [samples] });
    expect(states.at(-1)?.step).toBe("saved");
    expect(track.readyState).toBe("ended");
    expect(ctx.destinations[0]?.stream.tracks[0]?.readyState).toBe("ended");
    expect(samples.every((v) => v === 0)).toBe(true);
    expect(ctx.player.start).not.toHaveBeenCalled();
    check.play();
    expect(states.at(-1)?.step).toBe("playing");
    expect(ctx.player.start).toHaveBeenCalledOnce();
    expect(ctx.player.connections).toEqual([ctx.gains[0]]);
    const saved = ctx.player.buffer!.getChannelData(0);
    expect(saved[0]).toBe(0.25);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(FakeAudioElement.instances).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(WebSocket).not.toHaveBeenCalled();
    expect(RTCPeerConnection).not.toHaveBeenCalled();
    check.stop();
    expect(ctx.player.stop).toHaveBeenCalledOnce();
    expect(saved.every((v) => v === 0)).toBe(true);
    expect(ctx.state).toBe("closed");
  });
});
