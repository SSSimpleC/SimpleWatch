import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  EdgeCacheReplica,
  EdgeCatalogItem,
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
  catalogSelectionOrder,
  reconcileCatalogPicks,
  toggleCatalogGroup,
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

function renderAdmin(
  client: QueryClient,
  view: "cloud-library" | "transfers" | "home-library",
) {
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

it("keeps pick order until explicitly sorting only the chosen episodes", () => {
  const picks = ["e1", "e12", "e2"];
  const list = ["e1", "e2", "e3", "e12"].map((versionId) => ({ versionId }));
  const order = catalogSelectionOrder(picks, list);
  expect(order.ranks.get("e2")).toBe(3);
  expect(order.canSort).toBe(true);
  expect(order.sorted).toEqual(["e1", "e2", "e12"]);
  expect(picks).toEqual(["e1", "e12", "e2"]);
  expect(catalogSelectionOrder(order.sorted, list).canSort).toBe(false);
  expect(catalogSelectionOrder(picks, list.slice(0, 2)).canSort).toBe(false);
});

it("retains filtered picks but drops changed, missing or already queued versions", () => {
  const clip = (id: string): EdgeCatalogItem => ({
    id,
    versionId: "v-" + id,
    sourceState: "present",
    relativePath: id,
    displayName: id,
    bytes: 1,
    mtimeMs: 1,
    sha256: null,
    cloudState: "not-requested",
  });
  const first = clip("first"),
    later = clip("later"),
    other = clip("other");
  const combined = toggleCatalogGroup([other, later], [first, later], false);
  expect(combined).toEqual([other, first, later]);
  expect(toggleCatalogGroup(combined, [first, later], true)).toEqual([other]);
  expect(reconcileCatalogPicks(combined, [], [])).toEqual(combined);
  expect(
    reconcileCatalogPicks(
      combined,
      [
        { ...first, versionId: "replacement" },
        { ...later, sourceState: "missing" },
      ],
      [],
    ),
  ).toEqual([other]);
  expect(
    reconcileCatalogPicks(
      combined,
      [later],
      [{ catalogVersionId: other.versionId }],
    ),
  ).toEqual([first, later]);
});

it("locks loaded catalog picks until the program is known", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  });
  client.setQueryData([...adminQueryKeys.edgeCatalog, { search: "" }], {
    pages: [
      {
        items: [
          {
            versionId: "one",
            sourceState: "present",
            relativePath: "one.mp4",
            displayName: "长夜",
            bytes: 42,
            cloudState: "ready",
          },
        ],
      },
    ],
    pageParams: [null],
  });
  const html = renderAdmin(client, "home-library");
  expect(html).toContain("正在核对已加入节目单的影片");
  expect(html).toMatch(
    /<input[^>]*aria-label="选择当前已加载结果"[^>]*disabled/,
  );
  expect(html).toMatch(/<input[^>]*aria-label="选择 长夜"[^>]*disabled/);
  await client.prefetchQuery({
    queryKey: adminQueryKeys.program,
    queryFn: () => Promise.reject(new Error("offline")),
    retry: false,
  });
  const failure = renderAdmin(client, "home-library");
  expect(failure).toContain("未能读取节目单");
  expect(failure).toMatch(
    /<input[^>]*aria-label="选择当前已加载结果"[^>]*disabled/,
  );
  expect(failure).toMatch(/<input[^>]*aria-label="选择 长夜"[^>]*disabled/);
  client.setQueryData(adminQueryKeys.program, null);
  const loaded = renderAdmin(client, "home-library");
  expect(loaded).not.toContain("正在核对");
  expect(loaded).not.toMatch(/<input[^>]*aria-label="选择 长夜"[^>]*disabled/);
});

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
