import { describe, expect, it } from "vitest";

import type { LiveStatus } from "../src/api.js";
import { LiveFreezeRecovery } from "../src/live-playback.js";
import { tabShareControl } from "../src/pages/room/LiveSources.js";
import {
  classifyViewerHealth,
  liveCloseCopy,
  liveQualityExplanation,
  type LiveViewerStats,
} from "../src/pages/RoomPage.js";

const healthySource: LiveStatus = {
  state: "online",
  hasVideo: true,
  hasAudio: true,
  videoTrackCount: 1,
  audioTrackCount: 1,
  sourceBitrateMbps: 3,
  sourcePacketLossPercent: 0.2,
  sourceHealth: "good",
  checkedAt: new Date(0).toISOString(),
};

describe("interrupted tab sharing", () => {
  const idle = {
    eligible: true,
    sourceState: "offline",
    sourceType: undefined,
  } as const;

  it("offers manual reselection only after eligibility and a vacant source return", () => {
    for (const blocked of [
      { eligible: false },
      { sourceState: undefined },
      { sourceState: "unknown" },
      { sourceType: "obs" },
      { sourceType: "tab" },
      { sourceState: "online" },
    ] as const) {
      const control = tabShareControl({ ...idle, ...blocked }, true);
      expect(control.ready).toBe(false);
      expect(control.notice).toContain("共享已停止");
    }
    const restored = tabShareControl(idle, true);
    expect(restored.ready).toBe(true);
    expect(restored.label).toContain("重新共享");
    expect(restored.notice).toContain("重新选择");
    expect(tabShareControl(idle, false).notice).toBe("");
  });
});

describe("live room closure", () => {
  it("describes browser capture separately from OBS", () => {
    expect(liveCloseCopy("tab").confirm).toContain("网页直播");
    expect(liveCloseCopy("tab").unconfirmed).toContain("关房尚未确认");
  });

  it.each(["obs", undefined] as const)(
    "distinguishes closing a room from stopping external OBS (%s)",
    (source) => {
      const copy = liveCloseCopy(source);
      expect(copy.confirm).toContain("在 OBS 中停止推流");
      expect(copy.unconfirmed).toContain("关房尚未确认");
      expect(copy.unconfirmed).toContain("在 OBS 中停止推流");
      expect(copy.unconfirmed).toContain("放映控制");
      expect(copy.unconfirmed).not.toContain("本机已停播");
      if (source !== "obs") expect(copy.confirm).toContain("如使用 OBS");
    },
  );
});

describe("live quality diagnosis", () => {
  it("does not reconnect for ordinary jitter, missing measurements, packet loss, stalls or tab suspension", () => {
    const high = { ...viewerStats(), jitterBufferMs: 1480 };
    for (const overrides of [
      { minimumBufferMs: null },
      { minimumBufferMs: 1400 },
      { jitterBufferMs: 500 },
      { rttMs: 260 },
      { freezes: 1 },
      { renderedFramesPerSecond: 5 },
      { packetLossPercent: 2 },
      { videoDataGrowing: false },
    ]) {
      const monitor = new LiveFreezeRecovery();
      for (let at = 0; at <= 10_000; at += 1000)
        expect(
          monitor.shouldReturnToEdge(1, at, { ...high, ...overrides }, true),
        ).toBe(false);
    }
    const monitor = new LiveFreezeRecovery();
    for (let at = 0; at <= 10_000; at += 1000)
      expect(monitor.shouldReturnToEdge(1, at, high, at !== 5000)).toBe(false);
  });
  it("allows one return to live after persistent excess delay across healthy samples, sharing the retry budget", () => {
    const monitor = new LiveFreezeRecovery();
    const high = { ...viewerStats(), jitterBufferMs: 1550 };
    for (let at = 0; at <= 6000; at += 1000)
      expect(monitor.shouldReturnToEdge(1, at, high, true)).toBe(false);
    expect(monitor.shouldReturnToEdge(1, 7000, high, true)).toBe(true);
    expect(monitor.requestRetry(8200)).toBe(true);
    expect(monitor.requestRetry(9300)).toBe(false);
    for (let at = 80_000; at <= 90_000; at += 1000)
      expect(monitor.shouldReturnToEdge(2, at, high, true)).toBe(false);
  });
  it("classifies packet loss, latency and render frame rate", () => {
    expect(classifyViewerHealth(0.5, 80, 30)).toBe("good");
    expect(classifyViewerHealth(1.5, 80, 30)).toBe("degraded");
    expect(classifyViewerHealth(0.2, 450, 30)).toBe("poor");
    expect(classifyViewerHealth(0.2, 80, 24)).toBe("good");
    expect(classifyViewerHealth(0.2, 80, 0)).toBe("poor");
    expect(classifyViewerHealth(null, null, null)).toBe("unknown");
  });

  it("distinguishes OBS uplink, viewer downlink and terminal rendering", () => {
    const viewer = viewerStats();
    expect(
      liveQualityExplanation(
        { ...healthySource, sourceHealth: "poor" },
        viewer,
      ),
    ).toContain("OBS 到服务器");
    expect(
      liveQualityExplanation(healthySource, {
        ...viewer,
        packetLossPercent: 2,
      }),
    ).toContain("观看端下行");
    expect(
      liveQualityExplanation(healthySource, {
        ...viewer,
        framesPerSecond: 0,
        renderedFramesPerSecond: 0,
        decodedFramesPerSecond: 30,
        health: "poor",
      }),
    ).toContain("解码或渲染");
  });

  it("does not describe an unmeasured OBS uplink as healthy", () => {
    const explanation = liveQualityExplanation(
      {
        ...healthySource,
        sourceHealth: "unknown",
        sourcePacketLossPercent: null,
        sourceBitrateMbps: null,
      },
      { ...viewerStats(), packetLossPercent: 2, health: "degraded" },
    );
    expect(explanation).toContain("观看端下行");
    expect(explanation).not.toMatch(/上行正常|OBS 上行正常/);
  });

  it("reports insufficient evidence when source or viewer measurements are unknown", () => {
    expect(
      liveQualityExplanation(
        {
          ...healthySource,
          sourceHealth: "unknown",
          sourcePacketLossPercent: null,
          sourceBitrateMbps: null,
        },
        viewerStats(),
      ),
    ).toContain("指标不足");
    expect(liveQualityExplanation(healthySource, null)).toContain("指标不足");
    expect(
      liveQualityExplanation(healthySource, {
        ...viewerStats(),
        packetLossPercent: null,
        framesPerSecond: null,
        renderedFramesPerSecond: null,
        decodedFramesPerSecond: null,
        health: "unknown",
      }),
    ).toContain("指标不足");
  });

  it("does not mistake healthy 24fps content for a browser decoder failure", () => {
    const viewer = {
      ...viewerStats(),
      framesPerSecond: 24,
      receivedFramesPerSecond: 24,
      decodedFramesPerSecond: 24,
      renderedFramesPerSecond: 24,
    };
    expect(
      classifyViewerHealth(
        viewer.packetLossPercent,
        viewer.rttMs,
        viewer.framesPerSecond,
      ),
    ).toBe("good");
    expect(liveQualityExplanation(healthySource, viewer)).not.toMatch(
      /解码或渲染|帧率不足/,
    );
  });
});

function viewerStats(): LiveViewerStats {
  return {
    bitrateMbps: 3,
    audioKbps: 192,
    freezes: 0,
    packetLossPercent: 0,
    rttMs: 80,
    jitterMs: 5,
    jitterBufferMs: 100,
    minimumBufferMs: 35,
    framesPerSecond: 30,
    receivedFramesPerSecond: 30,
    decodedFramesPerSecond: 30,
    droppedFramesPerSecond: 0,
    renderedFramesPerSecond: 30,
    videoBytesReceived: 1000,
    videoDataGrowing: true,
    protocol: "UDP",
    health: "good",
  };
}
