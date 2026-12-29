import { describe, expect, it } from "vitest";
import { liveSignalChange, reportCodec } from "../src/live-video.js";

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
