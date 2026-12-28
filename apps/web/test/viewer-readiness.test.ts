import type { PlaybackStatusSummary } from "@simplewatch/contracts";
import { it, expect } from "vitest";
import { viewerReadiness } from "../src/pages/room/ViewerReadiness.js";

const person = {
  id: "v",
  nickname: "Guest",
  accountId: null,
  role: "member",
  online: true,
} as const;
const snapshot = {
  mode: "vod",
  media: { id: "item", title: "A", durationSec: 90 },
  revision: 4,
  transport: {
    state: "playing",
    positionSec: 0,
    rate: 1,
    anchoredAtServerMs: 0,
  },
  members: [
    person,
    { ...person, id: "h", role: "host" },
    { ...person, id: "away", online: false },
  ],
} satisfies Parameters<typeof viewerReadiness>[0];
const receipt = {
  memberId: "v",
  nickname: "old",
  receivedAtMs: 10000,
  report: {
    mode: "vod",
    mediaId: "item",
    state: "playing",
    positionSec: 10,
    targetSec: 10.5,
    revision: 4,
    readyState: 4,
    videoFrames: 12,
  },
} satisfies PlaybackStatusSummary["reports"][number];
function read(
  change: Partial<PlaybackStatusSummary["reports"][number]["report"]> = {},
  now = 10000,
) {
  return viewerReadiness(
    snapshot,
    {
      serverNowMs: 10000,
      reports: [{ ...receipt, report: { ...receipt.report, ...change } }],
    },
    now,
  );
}
it("only counts current, connected viewers with a recent receipt, target and confirmed frame", () => {
  expect(read()).toEqual([
    { id: "v", name: "Guest", label: "播放中", tone: "ready" },
  ]);
  for (const change of [
    { mediaId: "old" },
    { revision: 3 },
    { videoFrames: null },
    { videoFrames: 0 },
    { targetSec: null },
    { targetSec: 10.51 },
    { readyState: 1 },
    { positionSec: null },
  ])
    expect(read(change)[0]?.tone).toBe("wait");
  expect(read({}, 18000)[0]?.label).toBe("待确认");
  expect(viewerReadiness({ ...snapshot, mode: "live" }, null, 0)).toEqual([]);
});
it("does not let a delayed receipt hide a blocked player", () => {
  const current = {
    ...receipt,
    report: { ...receipt.report, state: "user-action-required" as const },
  };
  expect(
    viewerReadiness(
      snapshot,
      {
        serverNowMs: 10000,
        reports: [current, { ...receipt, receivedAtMs: 9999 }],
      },
      10000,
    )[0],
  ).toMatchObject({ tone: "help", label: "等待跟随播放" });
  expect(
    viewerReadiness(
      { ...snapshot, transport: { ...snapshot.transport, state: "paused" } },
      { serverNowMs: 10000, reports: [current] },
      10000,
    )[0],
  ).toMatchObject({ tone: "wait", label: "等待开播" });
  expect(read({ state: "buffering" })[0]?.label).toBe("缓冲中");
  expect(read({ state: "error" })[0]?.tone).toBe("help");
});
