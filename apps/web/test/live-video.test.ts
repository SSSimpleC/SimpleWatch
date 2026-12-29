import { describe, expect, it } from "vitest";
import {
  liveSignalChange,
  reportCodec,
  hasUndecodedHevc,
  noVodPicture,
  hevcNotice,
} from "../src/live-video.js";

describe("live WHEP source identity", () => {
  const hevc = { sourceType: "obs", videoCodec: "H265" } as const;
  const avc = { ...hevc, videoCodec: "H264" };
  it("replaces a reader on codec change even for the same publisher", () => {
    expect(liveSignalChange(hevc, { ...avc, state: "online" })).toEqual({
      signal: avc,
      replace: true,
    });
    expect(liveSignalChange(avc, { ...hevc, state: "online" })).toEqual({
      signal: hevc,
      replace: true,
    });
    expect(liveSignalChange(avc, { ...avc, state: "online" }).replace).toBe(
      false,
    );
    expect(
      liveSignalChange(avc, { ...avc, state: "online", sourceType: "tab" })
        .replace,
    ).toBe(true);
  });
  it("keeps the confirmed codec across missing data or interrupted polling", () => {
    for (const state of ["online", "offline", "unknown"] as const) {
      expect(liveSignalChange(hevc, { state })).toEqual({
        signal: hevc,
        replace: false,
      });
    }
    expect(liveSignalChange(hevc, { ...avc, state: "offline" }).replace).toBe(
      false,
    );
  });
  it("exports only known video codecs, mapping H.265 to the existing report key", () => {
    expect(reportCodec("H264")).toBe("h264");
    expect(reportCodec("H265")).toBe("hevc");
    expect(reportCodec(undefined)).toBeNull();
    expect(reportCodec("unknown")).toBeNull();
  });
});
describe("HEVC diagnosis based on actual playback", () => {
  const stream = {
    videoCodec: "H265",
    videoDataGrowing: true,
    receivedFramesPerSecond: 25,
    decodedFramesPerSecond: 0,
  } as const;
  it("never diagnoses missing, stale or interrupted RTP as unsupported video", () => {
    expect(hasUndecodedHevc(null, 100)).toBe(false);
    expect(hasUndecodedHevc(stream, 2501)).toBe(false);
    expect(hasUndecodedHevc(stream, -1)).toBe(false);
    for (const change of [
      { videoCodec: null },
      { videoCodec: "H264" as const },
      { videoDataGrowing: false },
      { receivedFramesPerSecond: null },
      { receivedFramesPerSecond: 0 },
      { decodedFramesPerSecond: 0.1 },
      { decodedFramesPerSecond: null },
    ])
      expect(hasUndecodedHevc({ ...stream, ...change }, 150)).toBe(false);
    expect(hasUndecodedHevc(stream, 150)).toBe(true);
  });
  it("does not guess from file support labels, a paused frame or a timeline seek", () => {
    const video = {
      currentTime: 103,
      paused: false,
      seeking: false,
      videoWidth: 0,
      videoHeight: 0,
      readyState: 3,
      error: null,
    };
    expect(noVodPicture(video, 100)).toBe(true);
    expect(noVodPicture(video, 102)).toBe(false);
    for (const change of [
      { paused: true },
      { seeking: true },
      { videoWidth: 1920, videoHeight: 1080 },
      { readyState: 1 },
      { currentTime: 0 },
    ])
      expect(noVodPicture({ ...video, ...change }, 100)).toBe(false);
  });
  it("separates format negotiation from a confirmed decoding issue", () => {
    expect(hevcNotice("hevc-offer")).toContain("未提供");
    expect(hevcNotice("hevc-answer")).toContain("未协商");
    expect(hevcNotice("hevc-decode")).toContain("未能解出");
  });
});
