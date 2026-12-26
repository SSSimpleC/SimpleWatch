import { describe, expect, it } from "vitest";
import type { PlaybackStatusSummary } from "@simplewatch/contracts";
import { LiveFrameClock, estimateSpread } from "../src/live-frame-clock.js";
import {
  currentListeners,
  listenerCondition,
  livePlaybackFields,
} from "../src/live-report.js";
import { sourceIssue } from "../src/pages/room/LiveDirector.js";

function listener(
  shift: number,
  offset = 0,
): PlaybackStatusSummary["reports"][number] {
  return {
    memberId: String(shift),
    nickname: "Viewer",
    receivedAtMs: 10_000,
    report: {
      mode: "live",
      revision: 3,
      state: "playing",
      fps: 30,
      positionSec: null,
    },
    liveStats: {
      bitrateMbps: 5.5,
      audioKbps: 192,
      packetLossPercent: 0,
      jitterBufferMs: 90,
      freezes: 0,
      decodedFps: 30,
      clockRttMs: 60,
      frames: Array.from({ length: 5 }, (_, i) => ({
        rtp: 22_500 * (i + 1) + offset,
        atMs: 7900 + i * 250 + shift,
      })),
    },
  };
}

describe("presented program frames", () => {
  it("uses exact common frame keys, different join times and median across viewers", () => {
    const b = listener(670);
    b.liveStats!.frames![1]!.atMs -= 300;
    b.liveStats!.frames!.shift();
    expect(estimateSpread([listener(0), b, listener(30)])).toBe(670);
    expect(estimateSpread([listener(0), listener(50, 1)])).toBeNull();
    expect(estimateSpread([listener(0)])).toBeNull();
  });
  it("requires enough matches, fresh presentation, active playback and usable clocks", () => {
    const a = listener(75);
    const b = listener(103);
    b.liveStats!.clockRttMs = 450;
    expect(estimateSpread([a, b])).toBeNull();
    b.liveStats!.clockRttMs = 20;
    b.report.state = "reconnecting";
    expect(estimateSpread([a, b])).toBeNull();
    b.report.state = "playing";
    b.receivedAtMs = 12_000;
    expect(estimateSpread([a, b])).toBeNull();
    b.receivedAtMs = 10_000;
    b.liveStats!.frames!.splice(0, 3);
    expect(estimateSpread([a, b])).toBeNull();
  });
  it("retains common RTP landmarks over a 32-bit rollover and discards jumps", () => {
    const meter = new LiveFrameClock();
    meter.observe(undefined, 970, 970);
    meter.observe(0xfffff000, 1000, 1000);
    expect(meter.report(1010, 5010)).toEqual({});
    meter.calibrate(53, 1020);
    meter.observe(128, 1048, 1048);
    meter.observe(129, 1050, 1050);
    meter.observe(22800, 1300, 1300);
    expect(meter.report(1310, 5310)).toEqual({
      clockRttMs: 53,
      frames: [
        { rtp: 0xfffff000, atMs: 5000 },
        { rtp: 128, atMs: 5048 },
        { rtp: 22800, atMs: 5300 },
      ],
    });
    meter.observe(0xff000000, 1340, 1340);
    expect(meter.report(1350, 5350).frames).toHaveLength(1);
    expect(meter.report(2450, 6450)).toEqual({});
    meter.clear();
    expect(meter.report(1350, 5350)).toEqual({});
    meter.observe(22900, 60_000, 60_000);
    expect(meter.report(60_001, 64_001)).toEqual({});
  });
  it("excludes previous rooms, revisions, paused tabs and expired observations", () => {
    const entries = [
      listener(0),
      listener(1),
      listener(2),
      listener(3),
      listener(4),
    ];
    entries[1]!.report.mode = "vod";
    entries[2]!.report.revision = 2;
    entries[3]!.receivedAtMs = 1500;
    expect(
      currentListeners(
        { reports: entries, serverNowMs: 10_000 },
        3,
        "0",
        10_000,
      ),
    ).toEqual([entries[4]]);
    expect(livePlaybackFields(null, 0, true, 0)).toEqual({ fps: null });
    expect(listenerCondition(listener(0))).toBe("播放中");
    entries[4]!.liveStats!.freezes = 2;
    expect(listenerCondition(entries[4]!)).toBe("画面停顿");
  });
  it("distinguishes missing, unsupported and known mono signals without guessing stereo", () => {
    const track = {
      state: "online",
      hasAudio: true,
      hasVideo: true,
      audioTrackCount: 1,
      videoTrackCount: 1,
      sourceHealth: "unknown",
      sourceBitrateMbps: null,
      sourcePacketLossPercent: null,
      checkedAt: "",
    } as const;
    expect(sourceIssue({ ...track, audioChannelCount: 1 })).toContain("单声道");
    expect(sourceIssue({ ...track, audioChannelCount: 2 })).toBe("");
    expect(sourceIssue(track)).toBe("");
    expect(sourceIssue(undefined)).toBe("");
    expect(sourceIssue({ ...track, videoCodec: "H265" })).toContain("H.264");
    expect(sourceIssue({ ...track, hasAudio: false })).toContain("缺少音轨");
  });
});
