import { describe, expect, it, vi } from "vitest";
import {
  LiveFreezeRecovery,
  observeRenderedFrames,
  type FreezeObservation,
} from "../src/live-playback.js";

function observation(
  atMs: number,
  overrides: Partial<FreezeObservation> = {},
): FreezeObservation {
  return {
    generation: 1,
    atMs,
    foreground: true,
    enabled: true,
    started: true,
    videoBytesReceived: atMs * 100 + 1,
    renderedFrames: 30,
    ...overrides,
  };
}

describe("bounded live freeze recovery", () => {
  it("requires three seconds of actual video data growth without presentation", () => {
    const detector = new LiveFreezeRecovery();
    for (const atMs of [0, 1000, 2000])
      expect(detector.shouldRecover(observation(atMs))).toBe(false);
    expect(detector.shouldRecover(observation(3000))).toBe(true);
  });

  it.each([
    { foreground: false },
    { enabled: false },
    { started: false },
    { renderedFrames: null },
    { videoBytesReceived: null },
    { videoBytesReceived: 123 },
  ])(
    "does not treat unavailable/suspended playback as a freeze: %j",
    (overrides) => {
      const detector = new LiveFreezeRecovery();
      for (const atMs of [0, 1000, 2000, 3000, 4000])
        expect(detector.shouldRecover(observation(atMs, overrides))).toBe(
          false,
        );
    },
  );

  it("never recovers merely low FPS and resets after foreground/sample gaps", () => {
    const detector = new LiveFreezeRecovery();
    for (const atMs of [0, 1000, 2000, 3000, 4000])
      expect(
        detector.shouldRecover(
          observation(atMs, { renderedFrames: atMs / 1000 }),
        ),
      ).toBe(false);
    detector.shouldRecover(observation(5000, { foreground: false }));
    expect(detector.shouldRecover(observation(9000))).toBe(false);
    expect(detector.shouldRecover(observation(10000))).toBe(false);
  });

  it("shares two retries per minute across errors and reader generations", () => {
    const detector = new LiveFreezeRecovery();
    expect(detector.requestRetry(0)).toBe(true);
    for (const atMs of [1000, 2000, 3000])
      detector.shouldRecover(observation(atMs));
    expect(detector.shouldRecover(observation(4000))).toBe(true);
    for (const atMs of [5000, 6000, 7000, 8000, 9000])
      expect(detector.shouldRecover(observation(atMs, { generation: 2 }))).toBe(
        false,
      );
    expect(detector.requestRetry(10_000)).toBe(false);
    expect(detector.requestRetry(60_000)).toBe(true);
  });

  it("signals a confirmed freeze at the limit without consuming another retry", () => {
    const detector = new LiveFreezeRecovery();
    const limited = vi.fn();
    detector.requestRetry(0);
    detector.requestRetry(1000);
    for (const at of [2000, 3000, 4000])
      expect(detector.shouldRecover(observation(at), limited)).toBe(false);
    expect(limited).not.toHaveBeenCalled();
    expect(detector.shouldRecover(observation(5000), limited)).toBe(false);
    expect(limited).toHaveBeenCalledOnce();
    for (const at of [6000, 7000, 8000])
      detector.shouldRecover(observation(at, { renderedFrames: 31 }), limited);
    expect(limited).toHaveBeenCalledOnce();
    expect(detector.requestRetry(60_000)).toBe(true);
  });
});

describe("silent WHEP disconnect", () => {
  const quiet = {
    canRejoin: true,
    sourceAgeMs: 1200,
    videoMbps: 0,
    audioKbps: 0,
  };
  const disconnected = (
    atMs: number,
    overrides: Partial<FreezeObservation> = {},
  ) =>
    observation(atMs, {
      videoBytesReceived: 1234,
      disconnected: quiet,
      ...overrides,
    });

  it("waits five seconds and consumes the same retry budget as reader errors", () => {
    const detector = new LiveFreezeRecovery();
    expect(detector.requestRetry(0)).toBe(true);
    for (let at = 1000; at < 6000; at += 1000)
      expect(detector.shouldRecover(disconnected(at))).toBe(false);
    expect(detector.shouldRecover(disconnected(6000))).toBe(true);
    expect(detector.requestRetry(7000)).toBe(false);
    const limited = vi.fn();
    for (let at = 7000; at <= 12000; at += 1000) {
      expect(
        detector.shouldRecover(disconnected(at, { generation: 2 }), limited),
      ).toBe(false);
      expect(limited).toHaveBeenCalledTimes(at === 12000 ? 1 : 0);
    }
  });

  it.each([
    { started: false },
    { foreground: false },
    { enabled: false },
    { generation: 2 },
    { videoBytesReceived: null },
    { videoBytesReceived: 1235 },
    { renderedFrames: null },
    { renderedFrames: 31 },
    { disconnected: { ...quiet, canRejoin: false } },
    { disconnected: { ...quiet, sourceAgeMs: -1 } },
    { disconnected: { ...quiet, sourceAgeMs: 5001 } },
    { disconnected: { ...quiet, sourceAgeMs: NaN } },
    { disconnected: { ...quiet, audioKbps: 32 } },
    { disconnected: { ...quiet, audioKbps: null } },
    { disconnected: { ...quiet, videoMbps: null } },
  ])("breaks the quiet window on %j", (invalid) => {
    const detector = new LiveFreezeRecovery();
    for (let at = 0; at <= 9000; at += 1000)
      expect(
        detector.shouldRecover(disconnected(at, at === 4000 ? invalid : {})),
      ).toBe(false);
    expect(detector.shouldRecover(disconnected(10000))).toBe(true);
  });

  it("cannot combine a freeze, a brief disconnect, a recovery or a sampling gap", () => {
    const detector = new LiveFreezeRecovery();
    for (const at of [0, 1000, 2000])
      expect(detector.shouldRecover(observation(at))).toBe(false);
    for (const at of [3000, 4000, 5000, 6000, 7000])
      expect(detector.shouldRecover(disconnected(at))).toBe(false);
    expect(
      detector.shouldRecover(observation(8000, { videoBytesReceived: 1234 })),
    ).toBe(false);
    for (const at of [9000, 10000, 14000, 15000, 16000, 17000, 18000])
      expect(detector.shouldRecover(disconnected(at))).toBe(false);
    expect(detector.shouldRecover(disconnected(19000))).toBe(true);
  });
});

describe("presented frame observer", () => {
  it("uses presentedFrames/mediaTime rather than callback count and cancels on stop", () => {
    let callback!: VideoFrameRequestCallback;
    const video = {
      requestVideoFrameCallback: vi.fn((value: VideoFrameRequestCallback) => {
        callback = value;
        return 12;
      }),
      cancelVideoFrameCallback: vi.fn(),
    };
    const observer = observeRenderedFrames(
      video as unknown as HTMLVideoElement,
    );
    callback(100, {
      presentedFrames: 25,
      mediaTime: 0.9,
    } as VideoFrameCallbackMetadata);
    expect(observer.getCount()).toBe(25);
    expect(observer.getMediaTime()).toBe(0.9);
    const pending = callback;
    observer.stop();
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(12);
    pending(200, {
      presentedFrames: 30,
      mediaTime: 1.1,
    } as VideoFrameCallbackMetadata);
    expect(observer.getCount()).toBe(25);
    expect(video.requestVideoFrameCallback).toHaveBeenCalledTimes(2);
  });

  it("does not use decoded frames as evidence on browsers lacking rVFC", () => {
    const video = {
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 999 }),
    };
    const observer = observeRenderedFrames(
      video as unknown as HTMLVideoElement,
    );
    expect(observer.getCount()).toBeNull();
    expect(observer.getMediaTime()).toBeNull();
    observer.stop();
  });
});
