import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeAdvice, probeHevc } from "../src/hevc-probe.js";

function harness() {
  const controller = new AbortController();
  const close = vi.fn();
  const created = vi.fn();
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      constructor(config: RTCConfiguration) {
        created(config);
      }
      close = close;
    },
  );
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:sample");
  const revoke = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation(() => undefined);
  const read = vi
    .fn()
    .mockReturnValue({ data: new Uint8ClampedArray([22, 166, 182, 255]) });
  const draw = vi.fn();
  const preview = {
    width: 64,
    height: 36,
    getContext: () => ({ drawImage: draw, getImageData: read }),
  } as unknown as HTMLCanvasElement;
  const others: unknown[] = [];
  const video = Object.assign(new EventTarget(), {
    ownerDocument: {
      querySelectorAll: () => others,
      pictureInPictureElement: null as object | null,
    },
    muted: false,
    playsInline: false,
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 2,
    src: "",
    error: null as { code: number } | null,
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
  });
  const check = vi.fn(() => Promise.resolve(true));
  const run = () =>
    probeHevc(
      video as unknown as HTMLVideoElement,
      preview,
      controller.signal,
      check,
    );
  return {
    video,
    run,
    controller,
    create,
    revoke,
    created,
    close,
    check,
    others,
    draw,
    read,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local HEVC probe", () => {
  it("confirms a rendered sample separately from a missing live codec", async () => {
    const t = harness();
    t.check.mockResolvedValue(false);
    expect(t.create).not.toHaveBeenCalled();
    expect(t.created).not.toHaveBeenCalled();
    expect(await t.run()).toEqual({ sample: "decoded", offer: "missing" });
    expect(t.create.mock.calls[0]?.[0]).toMatchObject({ type: "video/mp4" });
    expect(t.video).toMatchObject({ muted: true, playsInline: true });
    expect(t.draw).toHaveBeenCalledWith(t.video, 0, 0, 64, 36);
    expect(t.created).toHaveBeenCalledWith({ iceServers: [] });
    expect(t.close).toHaveBeenCalledOnce();
    expect(t.video.pause).toHaveBeenCalledOnce();
    expect(t.video.removeAttribute).toHaveBeenCalledWith("src");
    expect(t.video.load).toHaveBeenCalledOnce();
    expect(t.revoke).toHaveBeenCalledWith("blob:sample");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([3, 4])(
    "does not infer a missing offer from media error %i",
    async (code) => {
      const t = harness();
      const pending = t.run();
      t.video.error = { code };
      t.video.dispatchEvent(new Event("error"));
      expect(await pending).toEqual({ sample: "failed", offer: "offered" });
      expect(t.draw).not.toHaveBeenCalled();
      expect(t.revoke).toHaveBeenCalledOnce();
    },
  );

  it.each(["unreadable", "denied", "size", "black"])(
    "keeps %s results inconclusive",
    async (kind) => {
      const t = harness();
      if (kind === "unreadable")
        t.read.mockImplementation(() => {
          throw Error("blocked");
        });
      if (kind === "denied")
        t.video.play.mockRejectedValue(
          new DOMException("blocked", "NotAllowedError"),
        );
      if (kind === "size") t.video.videoWidth = 0;
      if (kind === "black") t.read.mockReturnValue({ data: [0, 0, 0, 255] });
      const pending = t.run();
      await vi.advanceTimersByTimeAsync(7000);
      expect(await pending).toEqual({ sample: "unknown", offer: "offered" });
      expect(t.close).toHaveBeenCalledOnce();
      expect(t.revoke).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["playing", "pip", "safari"])(
    "does not interrupt another player: %s",
    async (kind) => {
      const t = harness();
      if (kind === "pip") t.video.ownerDocument.pictureInPictureElement = {};
      else
        t.others.push({
          paused: kind === "safari",
          webkitPresentationMode:
            kind === "safari" ? "picture-in-picture" : "inline",
        });
      expect(await t.run()).toEqual({ sample: "busy", offer: "offered" });
      expect(t.create).not.toHaveBeenCalled();
      expect(t.video.pause).not.toHaveBeenCalled();
      expect(t.video.play).not.toHaveBeenCalled();
      expect(t.close).toHaveBeenCalledOnce();
    },
  );

  it("does not start after cancellation", async () => {
    const t = harness();
    t.controller.abort();
    expect(await t.run()).toEqual({ sample: "unknown", offer: "unknown" });
    expect(t.create).not.toHaveBeenCalled();
    expect(t.created).not.toHaveBeenCalled();
  });

  it("cleans both operations on abort and ignores late media and offer completions", async () => {
    const t = harness();
    let finish!: (result: boolean) => void;
    t.check.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = t.run();
    t.controller.abort();
    expect(await pending).toEqual({ sample: "unknown", offer: "unknown" });
    finish(true);
    t.video.dispatchEvent(new Event("loadeddata"));
    t.video.dispatchEvent(new Event("ended"));
    await Promise.resolve();
    expect(t.draw).not.toHaveBeenCalled();
    expect(t.close).toHaveBeenCalledOnce();
    expect(t.revoke).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["absent", "rejected", "timeout"])(
    "retains frame success with %s WebRTC",
    async (kind) => {
      const t = harness();
      if (kind === "absent") vi.stubGlobal("RTCPeerConnection", undefined);
      if (kind === "rejected")
        t.check.mockRejectedValue(new Error("not available"));
      if (kind === "timeout") t.check.mockReturnValue(new Promise(() => {}));
      const pending = t.run();
      await vi.advanceTimersByTimeAsync(7000);
      expect(await pending).toEqual({ sample: "decoded", offer: "unknown" });
      expect(t.close).toHaveBeenCalledTimes(kind === "absent" ? 0 : 1);
      expect(t.revoke).toHaveBeenCalledOnce();
    },
  );
});

describe("live HEVC guidance", () => {
  it.each([
    ["Macintosh Chrome/149.0", "图形加速"],
    ["Macintosh Safari", "Safari"],
    ["Windows NT 10.0", "显卡驱动"],
    ["iPhone like Mac OS X", "Safari"],
  ])(
    "gives a browser-specific suggestion without assuming a broken device: %s",
    (ua, hint) => {
      const advice = probeAdvice({ sample: "decoded", offer: "missing" }, ua);
      expect(advice).toContain(hint);
      expect(advice).toContain("H.264");
      expect(advice).toContain("能播文件不代表能接收直播");
    },
  );
  it("suggests checking Windows HEVC components only for an actual sample failure, not a missing WebRTC codec", () => {
    const ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0 Edg/159.0";
    expect(
      probeAdvice({ sample: "decoded", offer: "missing" }, ua),
    ).not.toContain("扩展");
    expect(probeAdvice({ sample: "failed", offer: "missing" }, ua)).toMatch(
      /系统和性能.*显卡驱动.*视频扩展/,
    );
    expect(
      probeAdvice({ sample: "unknown", offer: "offered" }, ua),
    ).not.toContain("扩展");
    expect(probeAdvice({ sample: "failed", offer: "offered" }, ua)).toContain(
      "视频扩展",
    );
  });
  it("does not promise livestream playback from either probe", () => {
    expect(probeAdvice({ sample: "decoded", offer: "offered" }, "")).toContain(
      "进房确认",
    );
    expect(probeAdvice({ sample: "failed", offer: "offered" }, "")).toContain(
      "试播",
    );
    expect(probeAdvice({ sample: "decoded", offer: "unknown" }, "")).toContain(
      "再试",
    );
  });
});
