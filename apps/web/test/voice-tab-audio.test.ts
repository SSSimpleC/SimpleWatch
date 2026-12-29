import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureTabAudio,
  captureApplicationAudio,
  supportsApplicationAudio,
  supportsTabAudio,
  tabAudioErrorMessage,
} from "../src/voice/tab-audio.js";

const marker = vi.hoisted(() => ({ privateTabMarked: true }));
vi.mock("../src/capture-guard.js", () => marker);

class FakeTrack extends EventTarget {
  label = "";
  readyState = "live";
  enabled = true;
  muted = false;
  settings: MediaTrackSettings = { displaySurface: "browser" };
  handle: { handle?: string; origin?: string } | null = null;
  constructor(readonly kind: "audio" | "video") {
    super();
  }
  getSettings = () => this.settings;
  getCaptureHandle = () => this.handle;
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
}

function setup() {
  const video = new FakeTrack("video");
  const audio = new FakeTrack("audio");
  audio.label = "Tab audio";
  const tracks = [video, audio];
  const stream = { getTracks: () => tracks.slice() };
  const devices = {
    getDisplayMedia: vi.fn(() => Promise.resolve(stream)),
    getUserMedia: vi.fn(),
  };
  const activation = { isActive: true };
  vi.stubGlobal("navigator", {
    mediaDevices: devices,
    userActivation: activation,
  });
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("location", { origin: "https://watch.invalid" });
  const controller = new AbortController();
  const start = () => captureTabAudio(controller.signal);
  return { start, controller, tracks, video, audio, devices, activation };
}

afterEach(() => {
  marker.privateTabMarked = true;
  vi.unstubAllGlobals();
});

describe("dedicated playback tab audio", () => {
  it.each(["System Audio", "Application Audio", "Tab Audio", ""])(
    "does not infer the audio source from a browser picture: %s",
    async (label) => {
      const { start, audio, video } = setup();
      audio.label = label;
      await expect(start()).rejects.toThrow(/专用音频/);
      expect(video.readyState).toBe("ended");
      expect(audio.readyState).toBe("ended");
    },
  );
  it("opens the picker synchronously and returns only live audio after stopping video", async () => {
    const { start, controller, video, audio, devices } = setup();
    expect(supportsTabAudio()).toBe(true);
    const pending = start();
    expect(devices.getDisplayMedia.mock.calls[0]).toMatchObject([
      {
        video: { displaySurface: "browser" },
        audio: { suppressLocalAudioPlayback: false, restrictOwnAudio: true },
        selfBrowserSurface: "exclude",
        systemAudio: "exclude",
        windowAudio: "exclude",
        monitorTypeSurfaces: "exclude",
        surfaceSwitching: "exclude",
      },
    ]);
    expect(await pending).toBe(audio);
    expect(video.readyState).toBe("ended");
    expect(audio.readyState).toBe("live");
    expect(devices.getUserMedia).not.toHaveBeenCalled();
    controller.abort();
    expect(audio.readyState).toBe("ended");
  });

  it("does not request permission without protection, a gesture or a live owner", async () => {
    const { start, activation, devices, controller } = setup();
    marker.privateTabMarked = false;
    expect(supportsTabAudio()).toBe(false);
    await expect(start()).rejects.toThrow(/Chrome/);
    marker.privateTabMarked = true;
    activation.isActive = false;
    await expect(start()).rejects.toThrow(/点击/);
    activation.isActive = true;
    controller.abort();
    await expect(start()).rejects.toThrow(/取消/);
    expect(devices.getDisplayMedia).not.toHaveBeenCalled();
  });

  it.each(["window", "monitor", "unknown"])(
    "rejects %s even with audio",
    async (surface) => {
      const { start, video, audio } = setup();
      video.settings = surface === "unknown" ? {} : { displaySurface: surface };
      await expect(start()).rejects.toThrow(/浏览器标签页/);
      expect(video.readyState).toBe("ended");
      expect(audio.readyState).toBe("ended");
    },
  );

  it.each([
    { handle: "simplewatch-room" },
    { origin: "https://watch.invalid" },
  ])("rejects a private page identified by %o", async (handle) => {
    const { start, video, audio } = setup();
    video.handle = handle;
    await expect(start()).rejects.toThrow(/SimpleWatch/);
    expect(video.readyState).toBe("ended");
    expect(audio.readyState).toBe("ended");
  });

  it.each(["no audio", "no video", "extra audio", "extra video"])(
    "releases every track for %s",
    async (kind) => {
      const { start, tracks } = setup();
      if (kind === "no audio") tracks.pop();
      if (kind === "no video") tracks.shift();
      if (kind === "extra audio") tracks.push(new FakeTrack("audio"));
      if (kind === "extra video") tracks.push(new FakeTrack("video"));
      await expect(start()).rejects.toThrow(/勾选/);
      for (const track of tracks) expect(track.readyState).toBe("ended");
    },
  );

  it("releases a selection that resolves after cancellation", async () => {
    const { start, controller, tracks } = setup();
    const pending = start();
    controller.abort();
    await expect(pending).rejects.toThrow(/取消/);
    for (const track of tracks) expect(track.readyState).toBe("ended");
  });

  it("refuses a browser that ends audio along with video", async () => {
    const { start, video, audio } = setup();
    video.stop.mockImplementation(() => {
      video.readyState = "ended";
      audio.readyState = "ended";
    });
    await expect(start()).rejects.toThrow(/中断/);
  });

  it("requires confirmation that the local picture was stopped", async () => {
    const { start, video, audio } = setup();
    video.stop.mockImplementationOnce(() => undefined);
    await expect(start()).rejects.toThrow(/中断/);
    expect(video.readyState).toBe("ended");
    expect(audio.readyState).toBe("ended");
  });

  it.each(["disabled", "muted", "ended"])(
    "refuses %s audio",
    async (condition) => {
      const { start, video, audio } = setup();
      if (condition === "disabled") audio.enabled = false;
      if (condition === "muted") audio.muted = true;
      if (condition === "ended") audio.readyState = "ended";
      await expect(start()).rejects.toThrow(/中断/);
      expect(video.readyState).toBe("ended");
      expect(audio.readyState).toBe("ended");
    },
  );

  it("fails closed when audio becomes muted", async () => {
    const { start, audio } = setup();
    const track = await start();
    const interrupted = vi.fn();
    track.addEventListener("mute", interrupted);
    audio.dispatchEvent(new Event("mute"));
    expect(interrupted).toHaveBeenCalledOnce();
    expect(audio.readyState).toBe("ended");
  });

  it("redacts picker, capture and SDK errors", async () => {
    const { start, video, devices, tracks } = setup();
    devices.getDisplayMedia.mockRejectedValueOnce(
      new DOMException("private", "NotAllowedError"),
    );
    await expect(start().catch(tabAudioErrorMessage)).resolves.toMatch(/取消/);
    video.getCaptureHandle = () => {
      throw new Error("private");
    };
    await expect(start()).rejects.toThrow(
      /^未能共享标签页声音，请检查浏览器权限后重试。$/,
    );
    expect(tabAudioErrorMessage(new Error("private"))).not.toContain("private");
    for (const track of tracks) expect(track.readyState).toBe("ended");
  });
});

describe("desktop Chromium application audio (opt in)", () => {
  const win =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/149.0.0.0 Edg/149.0.0.0";
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/149.0.0.0 Safari/537.36";

  it.each([mac, win, mac.replace("Chrome/149", "Chrome/143")])(
    "keeps per-application audio only after disposing of window video: %s",
    async (ua) => {
      const { controller, video, audio, devices } = setup();
      Object.assign(navigator, { userAgent: ua });
      expect(supportsApplicationAudio()).toBe(true);
      video.settings = { displaySurface: "window" };
      audio.label = "Application Audio";
      const source = await captureApplicationAudio(controller.signal);
      expect(devices.getDisplayMedia.mock.calls[0]).toMatchObject([
        {
          video: { displaySurface: "window" },
          windowAudio: "window",
          systemAudio: "exclude",
          surfaceSwitching: "exclude",
          selfBrowserSurface: "exclude",
          monitorTypeSurfaces: "exclude",
        },
      ]);
      expect(source).toBe(audio);
      expect(video.readyState).toBe("ended");
      expect(devices.getUserMedia).not.toHaveBeenCalled();
      controller.abort();
      expect(audio.readyState).toBe("ended");
    },
  );
  it.each([
    ["System Audio", "window"],
    ["Tab audio", "window"],
    ["", "window"],
    ["Application audio", "window"],
    ["Application Audio ", "window"],
    ["Application Audio", "monitor"],
    ["Application Audio", "browser"],
    ["Unverified player name", "window"],
  ])(
    "rejects ambiguous labels or surfaces: %s / %s",
    async (label, surface) => {
      const { controller, video, audio } = setup();
      Object.assign(navigator, { userAgent: win });
      video.settings = { displaySurface: surface };
      audio.label = label;
      const pending = captureApplicationAudio(controller.signal);
      await expect(pending).rejects.toThrow(/应用|整机/);
      expect(await pending.catch(tabAudioErrorMessage)).not.toContain(
        "Unverified player name",
      );
      expect(audio.readyState).toBe("ended");
      expect(video.readyState).toBe("ended");
    },
  );
  it.each(["", mac.replace("Chrome", "Version"), "Chrome/150 Android Mobile"])(
    "does not request a window from an unsupported platform: %s",
    async (ua) => {
      const { controller, devices } = setup();
      Object.assign(navigator, { userAgent: ua });
      expect(supportsApplicationAudio()).toBe(false);
      await expect(captureApplicationAudio(controller.signal)).rejects.toThrow(
        /试用/,
      );
      expect(devices.getDisplayMedia).not.toHaveBeenCalled();
    },
  );
});
