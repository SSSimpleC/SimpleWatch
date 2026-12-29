import { describe, expect, it, vi } from "vitest";

import {
  classifyViewerHealth,
  LiveStatsSampler,
  liveDisplayChanged,
} from "../src/live-stats.js";
import { livePlaybackFields } from "../src/live-report.js";

function report(
  atMs: number,
  fields: Record<string, unknown> = {},
): RTCStatsReport {
  return new Map([
    [
      "video",
      {
        id: "video",
        type: "inbound-rtp",
        timestamp: atMs,
        kind: "video",
        ssrc: 1,
        bytesReceived: 100_000 + atMs * 500,
        packetsReceived: 100 + atMs,
        packetsLost: 0,
        framesReceived: 20 + atMs * 0.024,
        framesDecoded: 20 + atMs * 0.024,
        framesDropped: 0,
        jitterBufferDelay: 20 + atMs * 0.0012,
        jitterBufferMinimumDelay: 5 + atMs * 0.00048,
        jitterBufferEmittedCount: 100 + atMs * 0.024,
        jitter: 0.005,
        transportId: "transport",
        ...fields,
      },
    ],
    [
      "transport",
      { id: "transport", type: "transport", selectedCandidatePairId: "pair" },
    ],
    [
      "pair",
      {
        id: "pair",
        type: "candidate-pair",
        localCandidateId: "local",
        currentRoundTripTime: 0.08,
      },
    ],
    ["local", { id: "local", type: "local-candidate", protocol: "udp" }],
  ]) as unknown as RTCStatsReport;
}

function context(
  atMs: number,
  generation = 1,
  renderedFrames: number | null = atMs * 0.024,
) {
  return { atMs, generation, renderedFrames };
}

describe("live statistics windows", () => {
  it("refreshes every visible badge transition, not every byte or millisecond", async () => {
    const reader = new LiveStatsSampler();
    const sample = (await reader.sample(
      { getStats: () => Promise.resolve(report(0)) },
      context(0),
    ))!;
    expect(liveDisplayChanged(null, sample)).toBe(true);
    const prev = {
      ...sample,
      rttMs: 40,
      packetLossPercent: 0,
      freezes: 0,
      health: "good" as const,
    };
    expect(
      liveDisplayChanged(prev, { ...prev, rttMs: 42, bitrateMbps: 6 }),
    ).toBe(false);
    for (const next of [
      { rttMs: 250 },
      { packetLossPercent: 0.1 },
      { freezes: 1 },
      { health: "degraded" as const },
    ]) {
      expect(liveDisplayChanged(prev, { ...prev, ...next })).toBe(true);
      expect(liveDisplayChanged({ ...prev, ...next }, prev)).toBe(true);
    }
  });

  it("measures uneven frame spacing independently of average FPS and JS callbacks", async () => {
    const sampler = new LiveStatsSampler();
    let at = 0;
    const peer = {
      getStats: () =>
        Promise.resolve(
          report(at, {
            jitterBufferTargetDelay: 40 + at * 0.00144,
            totalDecodeTime: 2 + at * 0.000096,
            // 25 pairs of 10/30 ms native intervals, not the page's 24 frames.
            framesRendered: 200 + at * 0.05,
            totalInterFrameDelay: 10 + at / 1000,
            totalSquaredInterFrameDelay: 2 + at * 0.000025,
          }),
        ),
    };
    const cadence = {
      takeCadence: vi.fn(() => ({
        intervals: 22,
        medianMs: 40,
        maxMs: 85,
        longGaps: 1,
        skippedCallbacks: 1,
      })),
    };
    const sample = (nativeSurface = false) =>
      sampler.sample(peer, { ...context(at), cadence, nativeSurface });
    expect(await sample()).toMatchObject({
      cadence: null,
      targetBufferMs: null,
      decodeMs: null,
      interFrameStdDevMs: null,
    });
    at = 500;
    expect(await sample()).toBeNull();
    expect(cadence.takeCadence).toHaveBeenCalledTimes(1);
    at = 1000;
    const result = await sample();
    expect(result?.targetBufferMs).toBeCloseTo(60);
    expect(result?.decodeMs).toBeCloseTo(4);
    expect(result?.interFrameStdDevMs).toBeCloseTo(10);
    expect(result?.cadence).toMatchObject({ longGaps: 1, skippedCallbacks: 1 });
    const sent = livePlaybackFields(result, 0, true, 0, true).liveStats;
    expect(sent).not.toHaveProperty("cadence");
    expect(sent).not.toHaveProperty("targetBufferMs");
    at = 2000;
    expect(await sample(true)).toMatchObject({
      cadence: null,
      interFrameStdDevMs: null,
    });
    at = 3000;
    expect(await sample()).toMatchObject({
      cadence: null,
      interFrameStdDevMs: null,
    });
    at = 4000;
    expect((await sample())?.interFrameStdDevMs).toBeCloseTo(10);
  });

  it("keeps the normal stats usable when optional counters are absent or roll back", async () => {
    const sampler = new LiveStatsSampler();
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(
          report(0, { jitterBufferTargetDelay: 12, totalDecodeTime: 3 }),
        )
        .mockResolvedValueOnce(
          report(1000, { jitterBufferTargetDelay: 1, totalDecodeTime: 1 }),
        ),
    };
    await sampler.sample(peer, context(0));
    expect(await sampler.sample(peer, context(1000))).toMatchObject({
      targetBufferMs: null,
      decodeMs: null,
      interFrameStdDevMs: null,
      cadence: null,
      renderedFramesPerSecond: 24,
      health: "good",
    });
  });

  it.each([
    ["video/H265", "H265"],
    ["video/HEVC", "H265"],
    ["VIDEO/h264", "H264"],
    ["audio/opus", null],
    ["video/rtx", null],
    [null, null],
  ])(
    "reads only the actual inbound codecId: %s",
    async (mimeType, expected) => {
      const stats = report(1000, { codecId: "active" });
      const entries = stats as unknown as Map<string, unknown>;
      entries.set("offered", { type: "codec", mimeType: "video/H265" });
      if (mimeType) entries.set("active", { type: "codec", mimeType });
      const sample = await new LiveStatsSampler().sample(
        { getStats: () => Promise.resolve(stats) },
        context(1000),
      );
      expect(sample?.videoCodec).toBe(expected);
    },
  );

  it("keeps network and decode evidence during PiP without reporting the throttled page as frozen", async () => {
    const sampler = new LiveStatsSampler();
    let at = 1000;
    const peer = {
      getStats: () => Promise.resolve(report(at, { freezeCount: at / 1000 })),
    };
    await sampler.sample(peer, context(at));
    for (at = 2000; at <= 7000; at += 1000) {
      const sample = await sampler.sample(peer, {
        ...context(at, 1, 24),
        nativeSurface: true,
      });
      expect(
        livePlaybackFields(sample, 0, true, sample?.freezes ?? null, true),
      ).toMatchObject({
        fps: null,
        liveStats: {
          receivedFps: 24,
          decodedFps: 24,
          bitrateMbps: 4,
          freezes: null,
        },
      });
    }
    expect(await sampler.sample(peer, context(at))).toMatchObject({
      renderedFramesPerSecond: null,
      freezes: null,
      decodedFramesPerSecond: 24,
    });
    at += 1000;
    expect(await sampler.sample(peer, context(at))).toMatchObject({
      renderedFramesPerSecond: 24,
      freezes: 1,
    });
  });

  it("measures audio separately and reports frame freezes only as window deltas", async () => {
    const sampler = new LiveStatsSampler();
    function withAudio(at: number, ssrc = 1) {
      const map = report(at, {
        freezeCount: Math.floor(at / 1000),
      }) as unknown as Map<string, unknown>;
      map.set("audio", {
        id: "opus",
        kind: "audio",
        type: "inbound-rtp",
        timestamp: at,
        ssrc,
        bytesReceived: 1000 + at * 24,
        packetsReceived: at * 0.049,
        packetsLost: at * 0.001,
        totalSamplesReceived: at * 48,
        concealedSamples: at * 0.48,
        insertedSamplesForDeceleration: at * 0.24,
        removedSamplesForAcceleration: at * 0.48,
      });
      return map as unknown as RTCStatsReport;
    }
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(withAudio(0))
        .mockResolvedValueOnce(withAudio(1000))
        .mockResolvedValueOnce(withAudio(2000, 2)),
    };
    expect(await sampler.sample(peer, context(0))).toMatchObject({
      audioKbps: null,
      freezes: null,
    });
    const measured = await sampler.sample(peer, context(1000));
    expect(measured).toMatchObject({
      audioKbps: 192,
      audioLossPercent: 2,
      audioConcealmentPercent: 1,
      audioStretchPercent: 1.5,
      freezes: 1,
      health: "degraded",
    });
    expect(livePlaybackFields(measured, 990, true, 1)).toMatchObject({
      fps: 24,
      liveStats: { audioKbps: 192, freezes: 1, decodedFps: 24 },
    });
    expect(livePlaybackFields(measured, 3600, true, 1)).toEqual({ fps: null });
    expect(livePlaybackFields(measured, 200, false, 1)).toEqual({ fps: null });
    expect(await sampler.sample(peer, context(2000))).toMatchObject({
      audioKbps: null,
      audioLossPercent: null,
      audioConcealmentPercent: null,
      audioStretchPercent: null,
      bitrateMbps: 4,
    });
  });
  it("starts unknown, computes deltas and keeps healthy 24fps sources healthy", async () => {
    const sampler = new LiveStatsSampler();
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(report(0))
        .mockResolvedValueOnce(report(1000)),
    };
    expect(await sampler.sample(peer, context(0))).toMatchObject({
      bitrateMbps: null,
      packetLossPercent: null,
      framesPerSecond: null,
      health: "unknown",
    });
    const result = await sampler.sample(peer, context(1000));
    expect(result?.minimumBufferMs).toBeCloseTo(20, 2);
    const legacy = livePlaybackFields(result, 0, true, 0).liveStats;
    expect(legacy).not.toHaveProperty("receivedFps");
    expect(legacy).not.toHaveProperty("minimumBufferMs");
    expect(livePlaybackFields(result, 0, true, 0, true).liveStats).toEqual({
      ...legacy,
      receivedFps: 24,
      minimumBufferMs: 20,
    });
    const bad = {
      ...result!,
      receivedFramesPerSecond: NaN,
      minimumBufferMs: 60001,
    };
    expect(livePlaybackFields(bad, 0, true, 0, true).liveStats).toMatchObject({
      receivedFps: null,
      minimumBufferMs: null,
    });
    expect(result).toMatchObject({
      bitrateMbps: 4,
      packetLossPercent: 0,
      receivedFramesPerSecond: 24,
      decodedFramesPerSecond: 24,
      renderedFramesPerSecond: 24,
      droppedFramesPerSecond: 0,
      framesPerSecond: 24,
      jitterMs: 5,
      rttMs: 80,
      protocol: "UDP",
      health: "good",
      videoDataGrowing: true,
    });
  });

  it("uses window jitter delay, not lifetime average", async () => {
    const sampler = new LiveStatsSampler();
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(report(0))
        .mockResolvedValueOnce(report(1000)),
    };
    await sampler.sample(peer, context(0));
    expect(
      (await sampler.sample(peer, context(1000)))?.jitterBufferMs,
    ).toBeCloseTo(50);
  });

  it("does not turn missing counters into zero or pretend decode is rendered evidence", async () => {
    const sampler = new LiveStatsSampler();
    const fields = {
      packetsLost: undefined,
      framesDecoded: undefined,
      framesReceived: undefined,
      framesDropped: undefined,
      jitter: undefined,
      jitterBufferDelay: undefined,
    };
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(report(0, fields))
        .mockResolvedValueOnce(report(1000, fields)),
    };
    await sampler.sample(peer, context(0, 1, null));
    expect(await sampler.sample(peer, context(1000, 1, null))).toMatchObject({
      packetLossPercent: null,
      framesPerSecond: null,
      receivedFramesPerSecond: null,
      decodedFramesPerSecond: null,
      renderedFramesPerSecond: null,
      droppedFramesPerSecond: null,
      jitterMs: null,
      jitterBufferMs: null,
      health: "unknown",
    });
  });

  it("labels actual zero frames as poor, not healthy", async () => {
    const sampler = new LiveStatsSampler();
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(report(0))
        .mockResolvedValueOnce(report(1000)),
    };
    await sampler.sample(peer, context(0, 1, 20));
    expect(await sampler.sample(peer, context(1000, 1, 20))).toMatchObject({
      framesPerSecond: 0,
      decodedFramesPerSecond: 24,
      health: "poor",
    });
    expect(classifyViewerHealth(null, null, null)).toBe("unknown");
    expect(classifyViewerHealth(0, 80, 24)).toBe("good");
  });

  it.each([
    ["bytes counter rollback", { bytesReceived: 1 }, 1000, 1],
    ["decode counter rollback", { framesDecoded: 1 }, 1000, 1],
    ["SSRC replacement", { ssrc: 2 }, 1000, 1],
    ["sample gap", {}, 6000, 1],
    ["generation replacement", {}, 1000, 2],
  ])(
    "resets the complete baseline after %s",
    async (_label, fields, atMs, generation) => {
      const sampler = new LiveStatsSampler();
      const peer = {
        getStats: vi
          .fn()
          .mockResolvedValueOnce(report(0))
          .mockResolvedValueOnce(report(atMs, fields)),
      };
      await sampler.sample(peer, context(0));
      expect(
        await sampler.sample(peer, context(atMs, generation)),
      ).toMatchObject({
        bitrateMbps: null,
        packetLossPercent: null,
        framesPerSecond: null,
        health: "unknown",
      });
    },
  );

  it("samples at most once per second and never overlaps getStats", async () => {
    const sampler = new LiveStatsSampler();
    let resolve!: (value: RTCStatsReport) => void;
    const peer = {
      getStats: vi.fn(
        () =>
          new Promise<RTCStatsReport>((done) => {
            resolve = done;
          }),
      ),
    };
    const first = sampler.sample(peer, context(0));
    expect(await sampler.sample(peer, context(1000))).toBeNull();
    expect(peer.getStats).toHaveBeenCalledTimes(1);
    resolve(report(0));
    await first;
    expect(await sampler.sample(peer, context(500))).toBeNull();
    expect(peer.getStats).toHaveBeenCalledTimes(1);
  });

  it("discards a pending result after generation replacement", async () => {
    const sampler = new LiveStatsSampler();
    let resolve!: (value: RTCStatsReport) => void;
    const oldPeer = {
      getStats: vi.fn(
        () =>
          new Promise<RTCStatsReport>((done) => {
            resolve = done;
          }),
      ),
    };
    const newPeer = { getStats: vi.fn().mockResolvedValue(report(1000)) };
    const pending = sampler.sample(oldPeer, context(0));
    expect(await sampler.sample(newPeer, context(1000, 2))).toBeNull();
    resolve(report(0));
    expect(await pending).toBeNull();
    expect(await sampler.sample(newPeer, context(1000, 2))).toMatchObject({
      health: "unknown",
    });
    expect(newPeer.getStats).toHaveBeenCalledTimes(1);
  });

  it("resets after getStats rejection and ignores ambiguous inbound video", async () => {
    const sampler = new LiveStatsSampler();
    const ambiguous = report(2000);
    (ambiguous as unknown as Map<string, unknown>).set("other", {
      id: "other",
      type: "inbound-rtp",
      kind: "video",
    });
    const peer = {
      getStats: vi
        .fn()
        .mockResolvedValueOnce(report(0))
        .mockRejectedValueOnce(new Error("closed"))
        .mockResolvedValueOnce(ambiguous)
        .mockResolvedValueOnce(report(3000)),
    };
    await sampler.sample(peer, context(0));
    expect(await sampler.sample(peer, context(1000))).toBeNull();
    expect(await sampler.sample(peer, context(2000))).toBeNull();
    expect(await sampler.sample(peer, context(3000))).toMatchObject({
      health: "unknown",
    });
  });
});
