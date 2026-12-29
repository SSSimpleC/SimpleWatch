import { describe, expect, it } from "vitest";
import type {
  PlaybackStatus,
  PlaybackStatusSummary,
} from "@simplewatch/contracts";
import {
  codecPreview,
  declaredHevc,
  receiverAdvice,
  receiverLabel,
  receiverReport,
} from "../src/live-receiver.js";

type Listener = PlaybackStatusSummary["reports"][number];
const playing: PlaybackStatus = {
  mode: "live",
  revision: 1,
  state: "playing",
  positionSec: 0,
  liveStats: {
    decodedFps: 29.9,
    bitrateMbps: 4,
    audioKbps: 128,
    jitterBufferMs: 50,
    packetLossPercent: 0,
    freezes: 0,
  },
};
const alice: Listener = {
  memberId: "account1",
  nickname: "Alice",
  receivedAtMs: 10000,
  report: playing,
};
const list =
  (...names: string[]) =>
  () =>
    names.map((mimeType) => ({ mimeType, clockRate: 90000 }));
describe("WebRTC HEVC compatibility without browser fingerprints", () => {
  it("does not confuse a missing API or privacy filtered list with incompatibility", () => {
    expect(
      declaredHevc(() => {
        throw new Error("restricted");
      }),
    ).toBe("unknown");
    expect(declaredHevc(() => undefined)).toBe("unknown");
    expect(declaredHevc(list("video/rtx"))).toBe("unknown");
    expect(declaredHevc(list("Video/H264", "video/vp9"))).toBe("hevc-unlisted");
    expect(declaredHevc(list("VIDEO/hevc"))).toBe("hevc-listed");
    expect(declaredHevc(list("video/H264", "video/H265"))).toBe("hevc-listed");
  });
  it("requires fresh measured HEVC decoding, not just an SDP capability or advertised source", () => {
    const probe = (
      report: PlaybackStatus,
      codec: string | null,
      failed = false,
      signal = "H265",
    ) => receiverReport("hevc-unlisted", report, signal, codec, failed);
    expect(probe(playing, "H265")).toBe("hevc-decoding");
    expect(probe(playing, "H264")).toBe("hevc-unlisted");
    expect(probe(playing, null)).toBe("hevc-unlisted");
    expect(probe({ ...playing, state: "paused" }, "H265")).toBe(
      "hevc-unlisted",
    );
    expect(
      probe(
        { ...playing, liveStats: { ...playing.liveStats!, decodedFps: 0 } },
        "H265",
      ),
    ).toBe("hevc-unlisted");
    expect(probe({ ...playing, state: "error" }, null, true)).toBe(
      "hevc-failed",
    );
    expect(probe(playing, "H265", true, "H264")).toBe("hevc-unlisted");
  });
  it("stops showing the HEVC failure on the next H264 programme", () => {
    expect(codecPreview([], ["account1"])).toContain("尚未确认");
    expect(
      codecPreview(
        [{ ...alice, liveReceiver: "hevc-listed" }],
        ["account1", "unknown"],
      ),
    ).toContain("尚未确认");
    expect(
      codecPreview([{ ...alice, liveReceiver: "hevc-unlisted" }], ["another"]),
    ).not.toContain("Alice");
    const failed = { ...alice, liveReceiver: "hevc-failed" } as const;
    expect(receiverAdvice([failed], true)).toMatch(/Alice.*H\.264/);
    expect(receiverAdvice([failed], false)).toBeNull();
    expect(receiverAdvice([alice], true)).toBeNull();
    expect(receiverLabel("hevc-decoding", false)).toBe("待确认");
    expect(receiverLabel("hevc-decoding", true)).toBe("正在解码");
    expect(receiverLabel(undefined, true)).toBe("待确认");
    expect(codecPreview([alice])).toContain("尚未确认");
    expect(codecPreview([{ ...alice, liveReceiver: "hevc-listed" }])).toContain(
      "开播后",
    );
    expect(
      codecPreview([{ ...alice, liveReceiver: "hevc-unlisted" }]),
    ).toContain("Alice");
  });
});
