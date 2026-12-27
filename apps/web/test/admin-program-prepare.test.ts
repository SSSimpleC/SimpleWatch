import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  EdgeCacheReplica,
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueItem,
} from "@simplewatch/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import { adminQueryKeys } from "../src/admin-data.js";
import {
  AdminEdgeView,
  ProgramQueuePanel,
} from "../src/pages/admin/AdminEdgeViews.js";

function render(state: ProgramQueue["state"], items: ProgramQueueItem[]) {
  const client = new QueryClient();
  client.setQueryData<ProgramQueue>(adminQueryKeys.program, {
    id: "queue",
    displayName: "节目单",
    state,
    revision: 2,
    createdAt: "",
    updatedAt: "",
    items,
    currentItemId: "current",
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        MemoryRouter,
        null,
        createElement(ProgramQueuePanel, { setMessage: () => {} }),
      ),
    ),
  );
}

it("offers preparation beside eligible evicted episodes in active programs only", () => {
  const base: ProgramQueueItem = {
    id: "episode",
    queueId: "queue",
    position: 0,
    displayName: "长夜",
    catalogVersionId: "source",
    transferId: null,
    mediaId: null,
    preparationState: "evicted",
    playbackState: "incomplete",
    watchCoverage: null,
    pinned: false,
  };
  const items: ProgramQueueItem[] = [
    base,
    { ...base, id: "ready", preparationState: "ready", mediaId: "media" },
    { ...base, id: "current", playbackState: "current" },
    { ...base, id: "missing", catalogVersionId: null },
  ];
  const html = render("active", items);
  expect(html.match(/aria-label="重新准备 长夜"/g)).toHaveLength(1);
  expect(html.match(/编排操作/g)).toHaveLength(items.length);
  expect(render("completed", items)).not.toContain("重新准备");
  expect(render("active", [])).toContain("从片库选片");
});

function renderAdmin(client: QueryClient, view: "cloud-library" | "transfers") {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        MemoryRouter,
        null,
        createElement(AdminEdgeView, { view, setMessage: () => {} }),
      ),
    ),
  );
}

it.each([
  ["manual-pin", true, "缓存已置顶，可在此取消", false],
  ["program-pin", false, "节目单已置顶", true],
  ["manual-and-program-pin", true, "缓存和节目单均已置顶，需分别取消", true],
  ["program-window", false, "节目单自动保护中", false],
] as const)(
  "distinguishes %s from the local pin control",
  (protectedReason, pinned, copy, link) => {
    const client = new QueryClient();
    client.setQueryData<EdgeCacheReplica[]>(adminQueryKeys.edgeCache, [
      {
        id: "cache",
        mediaId: "media",
        catalogVersionId: "source",
        displayName: "长夜",
        bytes: 1200,
        state: "protected",
        generation: 1,
        rowVersion: 1,
        sourceVerifiedAt: null,
        pinned,
        protectedReason,
      },
    ]);
    const html = renderAdmin(client, "cloud-library");
    expect(html).toContain(copy);
    expect(html).toContain(`aria-pressed="${pinned}"`);
    expect(html.includes('href="/admin#program-title"')).toBe(link);
    expect(html).not.toContain(protectedReason);
  },
);

it("directs blocked transfers to cloud storage and manual retry", () => {
  const client = new QueryClient();
  client.setQueryData<EdgeTransfer[]>(adminQueryKeys.edgeTransfers, [
    {
      id: "transfer",
      catalogVersionId: "source",
      displayName: "长夜",
      state: "blocked_storage",
      priority: 1,
      declaredBytes: 1200,
      transferredBytes: 0,
      attempts: 1,
      maxAttempts: 3,
      speedBytesPerSecond: null,
      etaSeconds: null,
      errorCode: null,
      errorMessage: null,
      updatedAt: "",
    },
  ]);
  const html = renderAdmin(client, "transfers");
  expect(html).toContain("请手动点击「重新排队」");
  expect(html).toContain('href="/admin?view=cloud-library"');
  expect(html).toContain("重新排队</button>");
});
