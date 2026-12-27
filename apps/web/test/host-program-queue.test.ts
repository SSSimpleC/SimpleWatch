import type { EdgeTransfer, ProgramQueueItem } from "@simplewatch/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import { HostProgramQueue } from "../src/pages/room/HostProgramQueue.js";
import { EpisodeEnd } from "../src/pages/room/EpisodeEnd.js";
import {
  samePreparation,
  prepareEpisodePrompt,
} from "../src/program-prepare.js";

function episode(
  position: number,
  overrides: Partial<ProgramQueueItem> = {},
): ProgramQueueItem {
  return {
    id: String(position),
    queueId: "queue",
    position,
    displayName: ["开场", "雨夜", "归途"][position]!,
    catalogVersionId: String(position),
    transferId: String(position),
    mediaId: String(position),
    preparationState: "ready",
    playbackState: "upcoming",
    watchCoverage: null,
    pinned: false,
    ...overrides,
  };
}

const current = episode(0, { playbackState: "current" });
const waiting = episode(2, { preparationState: "pending", mediaId: null });
const retained = episode(1, { playbackState: "incomplete" });

it("offers one extra episode without changing the film or presenting an unready item as playable", () => {
  const unbound = { ...waiting, transferId: null };
  const props = { onPrepare: () => undefined };
  const html = render(
    [{ ...retained, position: 0 }, { ...current, position: 1 }, unbound],
    props,
  );
  expect(html).toContain(">提前准备<");
  expect(html).not.toContain("播放下一集");
  expect(render([current, waiting], props)).not.toContain(">提前准备<");
  expect(
    render([current, { ...unbound, playbackState: "incomplete" }], props),
  ).not.toContain(">提前准备<");
  const prompt = prepareEpisodePrompt(unbound);
  expect(prompt.confirm).toBe("准备并置顶");
  expect(prompt.description).toContain("不切换当前节目");
  expect(samePreparation(unbound, waiting)).toBe(false);
  expect(samePreparation(unbound, { ...unbound, pinned: true })).toBe(false);
  const endProps = {
    next: unbound,
    transfers: [],
    locked: false,
    onReplay: () => undefined,
    onPick: () => undefined,
    onNext: () => undefined,
    ...props,
  };
  expect(renderToStaticMarkup(createElement(EpisodeEnd, endProps))).toContain(
    "提前准备",
  );
  expect(
    renderToStaticMarkup(
      createElement(EpisodeEnd, {
        ...endProps,
        notice: { id: unbound.id, failed: true, message: "网络中断" },
      }),
    ),
  ).toContain("去选片");
});

it("only offers re-preparation for an evicted catalog item, never for an active job or missing source", () => {
  const item = {
    ...retained,
    mediaId: null,
    preparationState: "evicted" as const,
  };
  const props = { onPrepare: () => undefined };
  expect(render([current, item], props)).toContain(">重新准备<");
  expect(render([current, item], { ...props, preparingId: item.id })).toMatch(
    /disabled=""[^>]*>正在请求</,
  );
  expect(
    render([current, { ...item, preparationState: "uploading" }], props),
  ).not.toContain(">重新准备<");
  expect(
    render([current, { ...item, catalogVersionId: null }], props),
  ).not.toContain(">重新准备<");
  expect(render([current, { ...item, mediaId: "stale" }], props)).not.toContain(
    ">重新准备<",
  );
});

function render(
  items: ProgramQueueItem[],
  props: Partial<Parameters<typeof HostProgramQueue>[0]> = {},
) {
  const currentItemId =
    items.find((item) => item.playbackState === "current")?.id ?? null;
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(HostProgramQueue, {
        program: {
          id: "queue",
          displayName: "节目单",
          state: "active",
          revision: 1,
          createdAt: "",
          updatedAt: "",
          items,
          currentItemId,
        },
        filter: "",
        transfers: [],
        playingItemId: currentItemId,
        suspendedItemId: null,
        pendingItemId: null,
        controlsReady: true,
        libraryAvailable: false,
        ended: true,
        playing: false,
        loading: false,
        error: null,
        onShowCurrent: () => {
          throw Error("unexpected replay");
        },
        onActivate: () => {
          throw Error("unexpected autoplay");
        },
        ...props,
      }),
    ),
  );
}

it("marks one existing row at the end of the current VOD, preserving replay", () => {
  const items = [current, episode(1), episode(2)];
  const html = render(items);
  expect(html.match(/<li /g)).toHaveLength(3);
  expect(html.match(/data-up-next="true"/g)).toHaveLength(1);
  expect(html).toContain("重新播放");
  expect(html).toMatch(
    /data-up-next="true".*?>雨夜<.*?云端已就绪.*?>播放下一集</,
  );
  expect(render(items, { ended: false })).not.toContain("下一集");
  expect(render(items, { playingItemId: null })).not.toContain("下一集");
  expect(render([current])).not.toContain("下一集");
});

it("keeps ready successors actionable when only transfer progress is unavailable", () => {
  const html = render([current, episode(1), waiting], {
    transferUnavailable: true,
  });
  expect(html).toContain("传输进度暂时不可用");
  expect(html).not.toContain("节目单暂时不可用");
  expect(html).toContain("播放下一集");
  expect(html).toMatch(/<button (?![^>]*disabled)[^>]*>播放下一集<\/button>/);
});

it("does not jump past an unready item, even when searching", () => {
  const items = [
    current,
    episode(1, { preparationState: "blocked", mediaId: null }),
    episode(2),
  ];
  const html = render(items);
  expect(html).toMatch(
    /data-up-next="true".*?>雨夜<.*?云端空间不足.*?href="\/admin\?view=transfers".*?>查看传输/,
  );
  expect(html).not.toContain("播放下一集");
  expect(render(items, { filter: "归途" })).not.toContain("下一集");
  const syncing = render([current, episode(1, { mediaId: null })]);
  expect(syncing).toContain("等待媒体同步");
  expect(syncing).not.toContain("播放下一集");
});

it("retains resume as the primary action and locks controls during activation", () => {
  const items = [
    current,
    {
      ...retained,
      watchCoverage: {
        historyId: "history",
        resumePositionSec: 42,
        durationMs: 100000,
        coveredMs: 42000,
        coveredRatio: 0.42,
        completed: false,
        completionKind: "incomplete" as const,
        ranges: [],
      },
    },
    episode(2),
  ];
  expect(render(items)).toMatch(
    /data-up-next="true".*?>继续 0:42<.*?>从头播放</,
  );
  const pending = render(items, { pendingItemId: retained.id });
  expect(pending).toContain("切换中");
  expect(pending.match(/disabled=""/g)).toHaveLength(4);
});

it("reports paused prefetch only for two occupied slots, including between rooms", () => {
  const paused = "占用了预取位置";
  const evicted = episode(1, {
    playbackState: "incomplete",
    preparationState: "evicted",
    mediaId: null,
  });
  expect(render([current, retained, waiting])).toContain(paused);
  expect(render([current, evicted, waiting])).not.toContain(paused);
  expect(render([retained, waiting])).not.toContain(paused);
  expect(
    render([episode(0, { playbackState: "incomplete" }), retained, waiting]),
  ).toContain(paused);
  const transfer: EdgeTransfer = {
    id: "1",
    catalogVersionId: "1",
    displayName: "雨夜",
    state: "leased",
    priority: 1,
    declaredBytes: 100,
    transferredBytes: 0,
    attempts: 1,
    maxAttempts: 5,
    speedBytesPerSecond: null,
    etaSeconds: null,
    errorCode: null,
    errorMessage: null,
    updatedAt: "",
  };
  const items = [
    current,
    { ...evicted, preparationState: "queued" as const },
    waiting,
  ];
  expect(render(items, { transfers: [transfer] })).toContain(paused);
  expect(
    render(items, { transfers: [{ ...transfer, state: "blocked_storage" }] }),
  ).not.toContain(paused);
});
