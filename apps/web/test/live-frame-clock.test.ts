import { describe, expect, it } from "vitest";
import type { PlaybackStatusSummary } from "@simplewatch/contracts";
import { LiveFrameClock, estimateSpread } from "../src/live-frame-clock.js";
import {
  advanceTrends,
  type ListenerTrends,
  currentListeners,
  listenerCondition,
  livePlaybackFields,
  pipelineAdvice,
} from "../src/live-report.js";
import {
  livePickerLabel,
  sourceIssue,
} from "../src/pages/room/LiveDirector.js";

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

describe("live audience pipeline", () => {
  function sample(
    id: number,
    received: number,
    decoded: number,
    rendered: number,
  ) {
    const row = listener(id);
    row.livePipeline = { receivedFps: received, minimumBufferMs: 80 };
    row.liveStats!.decodedFps = decoded;
    row.report.fps = rendered;
    return row;
  }

  it("deduplicates summaries, excludes waiting seats and resets on gaps and revision changes", () => {
    const rows = [sample(0, 10, 10, 10), sample(1, 10, 10, 10), listener(2)];
    rows[2]!.report.state = "user-action-required";
    let trends: ListenerTrends = new Map();
    for (const at of [10000, 10000, 10000, 12000, 14000, 18000, 20000, 22000]) {
      for (const row of rows) row.receivedAtMs = at;
      if (at === 22000) rows[0]!.report.revision++;
      trends = advanceTrends(trends, rows);
      expect(advanceTrends(trends, rows)).toBe(trends);
      if (at === 14000) expect(pipelineAdvice(rows, trends)).toContain("2/2");
      else expect(pipelineAdvice(rows, trends)).toBeNull();
    }
  });

  it("does not infer low input from a still, an unmeasured input or a low render counter", () => {
    const rows = [sample(0, 0, 0, 0), sample(1, 5, 5, 5), sample(2, 30, 30, 5)];
    delete rows[1]!.livePipeline;
    let trends: ListenerTrends = new Map();
    for (const at of [10000, 12000, 14000]) {
      for (const row of rows) row.receivedAtMs = at;
      trends = advanceTrends(trends, rows);
    }
    expect(pipelineAdvice(rows, trends)).toBeNull();
    expect(listenerCondition(rows[2]!, trends)).toBe("呈现偏慢");
  });

  it("separates reception, decode, presentation, loss, and excess buffering", () => {
    const rows = [
      sample(0, 30, 10, 10),
      sample(1, 30, 30, 10),
      listener(2),
      sample(3, 24, 24, 24),
      sample(4, 24, 24, 24),
    ];
    rows[2]!.liveStats!.packetLossPercent = 3;
    rows[3]!.liveStats!.jitterBufferMs = 900;
    rows[4]!.liveStats!.jitterBufferMs = 900;
    let trends: ListenerTrends = new Map();
    for (const at of [10000, 12000, 14000]) {
      for (const row of rows) row.receivedAtMs = at;
      trends = advanceTrends(trends, rows);
    }
    expect(rows.map((row) => listenerCondition(row, trends))).toEqual([
      "解码偏慢",
      "呈现偏慢",
      "下行丢包",
      "缓冲积压",
      "缓冲积压",
    ]);
    expect(pipelineAdvice(rows, trends)).toContain("2/5");
    delete rows[3]!.livePipeline;
    rows[3]!.receivedAtMs += 2000;
    trends = advanceTrends(trends, rows);
    expect(pipelineAdvice(rows, trends)).toBeNull();
  });
});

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
    expect(sourceIssue({ ...track, videoCodec: "H265" })).toBe("");
    expect(
      sourceIssue({ ...track, sourceType: "obs", videoCodec: "H265" }),
    ).toBe("");
    expect(
      sourceIssue({ ...track, sourceType: "tab", videoCodec: "H265" }),
    ).toContain("H.264");
    expect(sourceIssue({ ...track, videoCodec: "VP9" })).toContain("H.264");
    expect(sourceIssue({ ...track, hasAudio: false })).toContain("缺少音轨");
    const silent = {
      ...track,
      sourceType: "obs",
      state: "offline",
      hasAudio: false,
      audioTrackCount: 0,
    } as const;
    expect(livePickerLabel(silent, "offline")).toContain("缺少音轨");
    expect(
      livePickerLabel({ ...track, audioChannelCount: 1 }, "offline"),
    ).toContain("单声道");
    expect(livePickerLabel({ ...silent, draining: true }, "offline")).toContain(
      "断开",
    );
    expect(livePickerLabel(undefined, "unknown")).toBe("无法确认直播信号");
    expect(livePickerLabel(undefined, undefined)).toBe("正在检查直播信号");
    expect(
      livePickerLabel(
        { ...track, state: "offline", sourceType: "tab" },
        "offline",
      ),
    ).toBe("等待直播信号");
    expect(livePickerLabel(track, "online")).toBe("直播仍在继续");
    expect(
      livePickerLabel({ ...track, obsRejected: true }, "online"),
    ).toContain("未接管");
    expect(
      livePickerLabel({ ...track, sourceHealth: "poor" }, "online"),
    ).toContain("上行波动");
  });
});
