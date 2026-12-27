import { expect, it } from "vitest";
import type { RoomSnapshot } from "../src/api.js";
import type { VodStatus } from "../src/vod-controller.js";
import { isSteadyVodWait, VodWait } from "../src/pages/room/VodBuffering.js";

const room = {
  mode: "vod",
  transport: { state: "playing" },
  revision: 3,
  media: { id: "film" },
} as RoomSnapshot;
const status = {
  phase: "buffering",
  intentId: null,
  mediaId: "film",
  activeRevision: 3,
} as VodStatus;

it("only considers the current playing film outside controller recovery", () => {
  expect(isSteadyVodWait(room, status)).toBe(true);
  expect(isSteadyVodWait(room, { ...status, intentId: 1 })).toBe(false);
  expect(isSteadyVodWait(room, { ...status, activeRevision: 2 })).toBe(false);
  expect(isSteadyVodWait(room, { ...status, mediaId: "old" })).toBe(false);
  expect(isSteadyVodWait(room, { ...status, phase: "playing" })).toBe(false);
  expect(isSteadyVodWait({ ...room, mode: "live" }, status)).toBe(false);
  expect(
    isSteadyVodWait(
      { ...room, transport: { ...room.transport!, state: "paused" } },
      status,
    ),
  ).toBe(false);
});

function fixture() {
  const source = {
    ownerDocument: { hidden: false, pictureInPictureElement: null as unknown },
    isConnected: true,
    readyState: 2,
    currentTime: 42,
    paused: false,
  };
  const video = source as unknown as HTMLVideoElement;
  const wait = new VodWait();
  const sample = (ms: number) => wait.sample(video, ms);
  return { source, video, wait, sample };
}

it("distinguishes playback with little buffer from a long stop", () => {
  const { source, sample } = fixture();
  for (let t = 0; t <= 9000; t += 250) {
    source.currentTime += 0.125;
    expect(sample(t)).toBe("hidden");
  }
  expect(sample(10000)).toBe("hidden");
  expect(sample(10500)).toBe("waiting");
  for (let t = 11000; t < 17000; t += 250) expect(sample(t)).toBe("waiting");
  expect(sample(17000)).toBe("retry");
  source.currentTime += 0.1;
  expect(sample(17050)).toBe("hidden");
});

it.each([
  { paused: true },
  { ended: true },
  { seeking: true },
  { readyState: 3 },
  { error: {} },
  { isConnected: false },
  { ownerDocument: { hidden: true } },
  { webkitPresentationMode: "picture-in-picture" },
])("cancels a pending retry when the video changes: %o", (change) => {
  const { source, sample } = fixture();
  for (let t = 0; t < 8000; t += 250) sample(t);
  expect(sample(8000)).toBe("retry");
  Object.assign(source, change);
  expect(sample(8010)).toBe("hidden");
});

it("never carries wait time through PiP, a sample gap or a new element", () => {
  const { video, source, wait, sample } = fixture();
  sample(0);
  expect(sample(1500)).toBe("waiting");
  source.ownerDocument.pictureInPictureElement = video;
  expect(sample(1750)).toBe("hidden");
  source.ownerDocument.pictureInPictureElement = null;
  expect(sample(2000)).toBe("hidden");
  expect(sample(12000)).toBe("hidden");
  expect(sample(13500)).toBe("waiting");
  expect(wait.sample(fixture().video, 13750)).toBe("hidden");
});
