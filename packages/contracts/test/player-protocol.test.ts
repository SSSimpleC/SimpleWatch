import { describe, expect, it } from "vitest";
import {
  playbackStatusSchema,
  roomCommandAppliedSchema,
  roomSnapshotSchema,
} from "../src/index.js";

const snapshot = {
  roomId: "eb998c91-6b4f-4984-b29d-bb26a43f10fa",
  revision: 0,
  status: "active",
  mode: "idle",
  media: null,
  live: null,
  transport: null,
  hostMemberId: "c48a185e-264f-40a9-9f4a-9d1d0186227d",
  members: [],
  serverNowMs: 1_780_000_000_000,
};

describe("additive player protocol contracts", () => {
  it("still accepts a legacy snapshot without capabilities or command cause", () => {
    expect(roomSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it("keeps the applied revision separate from the current authority", () => {
    const receipt = roomCommandAppliedSchema.parse({
      commandId: "a9875c47-b2e5-479f-918d-10f8c5f100ac",
      revision: 1,
      snapshot: { ...snapshot, revision: 1 },
      currentSnapshot: { ...snapshot, revision: 3 },
    });
    expect(receipt.revision).toBe(1);
    expect(receipt.currentSnapshot.revision).toBe(3);
  });

  it("keeps unavailable observations null and rejects unknown or unbounded fields", () => {
    const report = {
      mode: "live",
      state: "playing",
      positionSec: null,
      revision: 1,
      fps: null,
    };
    expect(playbackStatusSchema.parse(report)).toEqual(report);
    expect(playbackStatusSchema.safeParse({ ...report, fps: 0 }).success).toBe(
      true,
    );
    for (const invalid of [
      { memberId: snapshot.hostMemberId },
      { signedUrl: "https://private.example.test/?token=secret" },
      { path: "/private/source.mkv" },
      { fps: Number.NaN },
      { positionSec: Number.POSITIVE_INFINITY },
      { readyState: 5 },
    ]) {
      expect(
        playbackStatusSchema.safeParse({ ...report, ...invalid }).success,
      ).toBe(false);
    }
  });

  it("pairs bounded frame samples with a clock RTT and rejects extra fields", () => {
    const sample = { rtp: 0, atMs: 0 };
    const report = (timing: object) => ({
      mode: "live",
      state: "playing",
      positionSec: null,
      revision: 0,
      liveStats: {
        bitrateMbps: null,
        audioKbps: null,
        jitterBufferMs: null,
        packetLossPercent: null,
        freezes: null,
        decodedFps: null,
        ...timing,
      },
    });
    const valid = report({
      frames: [sample, { rtp: 0xffff_ffff, atMs: Number.MAX_SAFE_INTEGER }],
      clockRttMs: 1000,
      receivedFps: 1000,
      minimumBufferMs: 60_000,
    });
    expect(playbackStatusSchema.parse(valid)).toEqual(valid);
    const liveMotion = {
      seconds: 15,
      medianMs: 17,
      p99Ms: 54,
      doubles: 14,
      longGaps: 13,
    };
    expect(playbackStatusSchema.parse({ ...valid, liveMotion })).toMatchObject({
      liveMotion,
    });
    for (const change of [
      { seconds: 5 },
      { seconds: 31 },
      { medianMs: 0 },
      { p99Ms: 3 },
      { p99Ms: 1201 },
      { doubles: -1 },
      { longGaps: 3.2 },
      { doubles: 4800, longGaps: 1 },
      { raw: "rejected" },
    ])
      expect(
        playbackStatusSchema.safeParse({
          ...valid,
          liveMotion: { ...liveMotion, ...change },
        }).success,
      ).toBe(false);
    for (const change of [
      { mode: "vod" },
      { state: "paused" },
      { liveStats: undefined },
    ])
      expect(
        playbackStatusSchema.safeParse({ ...valid, liveMotion, ...change })
          .success,
      ).toBe(false);
    for (const invalid of [
      { frames: [sample] },
      { receivedFps: -1 },
      { receivedFps: 1001 },
      { receivedFps: NaN },
      { minimumBufferMs: Infinity },
      { minimumBufferMs: -1 },
      { minimumBufferMs: 60_001 },
      { clockRttMs: 0 },
      { frames: [], clockRttMs: 0 },
      { frames: Array(25).fill(sample), clockRttMs: 1 },
      { frames: [sample], clockRttMs: -1 },
      { frames: [sample], clockRttMs: 1001 },
      ...[
        { rtp: -1 },
        { rtp: 0x1_0000_0000 },
        { rtp: 1.5 },
        { atMs: -1 },
        { atMs: 1.5 },
        { atMs: Number.MAX_SAFE_INTEGER + 1 },
        { nickname: "viewer" },
        { address: "example.invalid" },
      ].map((extra) => ({ frames: [{ ...sample, ...extra }], clockRttMs: 1 })),
    ]) {
      expect(playbackStatusSchema.safeParse(report(invalid)).success).toBe(
        false,
      );
    }
  });
});
