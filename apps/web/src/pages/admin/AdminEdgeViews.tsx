import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  CloudStorageSummary,
  EdgeAgentSummary,
  EdgeCacheReplica,
  EdgeCatalogItem,
  EdgeCatalogPage,
  EdgeCatalogRefreshResponse,
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueMoveRequest,
} from "@simplewatch/contracts";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Link, useLocation } from "react-router";
import { Icon } from "../../components/Prism.js";
import { useHostConfirmation } from "./use-host-confirmation.js";
import { CatalogReview } from "./CatalogReview.js";
import { FilmSpine } from "./FilmSpine.js";
import { adminQueryKeys, adminQueryKeysForEvent } from "../../admin-data.js";
import { api, ApiError, type MediaItem } from "../../api.js";
import {
  canPrepareEpisode,
  prepareEpisode,
  prepareEpisodePrompt,
  prepareEpisodeSuccess,
  prepareEpisodeLabel,
  samePreparation,
} from "../../program-prepare.js";
import { currentSessionGeneration } from "../../session-generation.js";
import { programTransfer, programTransferNotice } from "../../room-program.js";
import { useSession } from "../../store.js";

export type AdminView =
  | "screening"
  | "home-library"
  | "cloud-library"
  | "transfers"
  | "system";

interface EdgeAdminSummary {
  agents: EdgeAgentSummary[];
  storage: CloudStorageSummary;
}

type ProgramItem = ProgramQueue["items"][number];
type CatalogSourceFilter = "all" | "present" | "missing" | "changed";

interface PendingCatalogScan {
  readonly baselineLastCompleteScanAt: string | null;
  readonly state: "submitting" | "queued" | "leased";
}

const catalogPathCollator = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

export const adminViews: ReadonlyArray<{ id: AdminView; label: string }> = [
  { id: "screening", label: "放映" },
  { id: "home-library", label: "家庭片库" },
  { id: "cloud-library", label: "云端片库" },
  { id: "transfers", label: "传输" },
  { id: "system", label: "系统" },
] as const;

export function adminViewFromSearch(search: string): AdminView {
  const candidate = new URLSearchParams(search).get("view");
  return adminViews.some((view) => view.id === candidate)
    ? (candidate as AdminView)
    : "screening";
}

export function buildProgramMoveRequest(
  queue: { revision: number; items: readonly Pick<ProgramItem, "id">[] },
  index: number,
  direction: ProgramQueueMoveRequest["direction"],
): ProgramQueueMoveRequest | null {
  const item = queue.items[index];
  if (!item || !queue.items[index + (direction === "up" ? -1 : 1)]) return null;
  return { expectedRevision: queue.revision, itemId: item.id, direction };
}

export function filterCatalogItems(
  items: readonly EdgeCatalogItem[],
  search: string,
  sourceState: CatalogSourceFilter,
  cloudState: "all" | EdgeCatalogItem["cloudState"],
): EdgeCatalogItem[] {
  const needle = search.trim().toLocaleLowerCase();
  return items.filter(
    (item) =>
      (sourceState === "all" || item.sourceState === sourceState) &&
      (cloudState === "all" || item.cloudState === cloudState) &&
      (needle.length === 0 ||
        item.displayName.toLocaleLowerCase().includes(needle) ||
        item.relativePath.toLocaleLowerCase().includes(needle)),
  );
}

export function mergeCatalogPages(
  pages: readonly Pick<EdgeCatalogPage, "items">[],
): EdgeCatalogItem[] {
  const byVersion = new Map<string, EdgeCatalogItem>();
  for (const page of pages) {
    for (const item of page.items) byVersion.set(item.versionId, item);
  }
  return [...byVersion.values()].sort(
    (left, right) =>
      catalogPathCollator.compare(left.relativePath, right.relativePath) ||
      left.versionId.localeCompare(right.versionId),
  );
}

export function buildCatalogScanRequest(
  accountRole: "host" | "viewer" | undefined,
  csrfToken: string | null,
  agent: Pick<EdgeAgentSummary, "id" | "state">,
  pending: boolean,
): { readonly path: string; readonly init: RequestInit } | null {
  if (
    accountRole !== "host" ||
    !csrfToken ||
    pending ||
    agent.state === "revoked"
  ) {
    return null;
  }
  return {
    path: `/api/v1/admin/edge/agents/${encodeURIComponent(agent.id)}/catalog/refresh`,
    init: {
      method: "POST",
      headers: { "x-csrf-token": csrfToken },
      body: "{}",
    },
  };
}

type Feedback = { setMessage: (message: string) => void };

const transferQuery = {
  queryKey: adminQueryKeys.edgeTransfers,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<EdgeTransfer[]>("/api/v1/admin/edge/transfers", { signal }),
};

export function ProgramQueuePanel({ setMessage }: Feedback) {
  const queryClient = useQueryClient();
  const adminCsrf = useSession((state) => state.adminCsrf);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const queue = useQuery({
    queryKey: adminQueryKeys.program,
    queryFn: ({ signal }) =>
      api<ProgramQueue | null>("/api/v1/admin/program", { signal }),
  });
  const program = queue.data;
  const transfers = useQuery({
    ...transferQuery,
    enabled: Boolean(
      adminCsrf &&
      program?.items.some(
        (item) => item.transferId && item.preparationState !== "ready",
      ),
    ),
  });
  const { confirming, confirmHostAction } = useHostConfirmation("program");

  async function applyQueueMutation(
    action: string,
    request: () => Promise<ProgramQueue>,
    successCopy: string,
    {
      current = () => true,
      refreshTransfers = false,
      refreshCache = false,
    }: {
      current?: () => boolean;
      refreshTransfers?: boolean;
      refreshCache?: boolean;
    } = {},
  ) {
    if (!adminCsrf || pendingAction) return;
    const generation = currentSessionGeneration();
    const valid = () =>
      current() &&
      generation === currentSessionGeneration() &&
      useSession.getState().account?.role === "host" &&
      useSession.getState().adminCsrf === adminCsrf;
    if (!valid()) return;
    setPendingAction(action);
    setMessage("");
    try {
      const next = await request();
      if (!valid()) return;
      const latest = queryClient.getQueryData<ProgramQueue | null>(
        adminQueryKeys.program,
      );
      if (latest?.id === next.id && latest.revision <= next.revision) {
        queryClient.setQueryData(adminQueryKeys.program, next);
      }
      setMessage(successCopy);
      if (action.startsWith("remove:"))
        await queryClient.invalidateQueries({ queryKey: adminQueryKeys.media });
      if (refreshCache) {
        await queryClient.invalidateQueries({
          queryKey: adminQueryKeys.edgeCache,
        });
      }
    } catch (error) {
      if (!valid()) return;
      setMessage(mutationErrorCopy(error));
      if (
        !refreshTransfers &&
        error instanceof ApiError &&
        error.code === "PROGRAM_REVISION_CONFLICT"
      ) {
        await queryClient.invalidateQueries({
          queryKey: adminQueryKeys.program,
        });
      }
    } finally {
      if (refreshTransfers && valid()) {
        await Promise.all(
          adminQueryKeysForEvent("edge.transfer.changed").map((queryKey) =>
            queryClient.invalidateQueries({ queryKey }),
          ),
        );
      }
      setPendingAction(null);
    }
  }

  async function prepareItem(item: ProgramItem) {
    if (
      program?.state !== "active" ||
      !adminCsrf ||
      pendingAction ||
      program.currentItemId === item.id ||
      !canPrepareEpisode(item)
    )
      return;
    const { title, description, confirm } = prepareEpisodePrompt(item);
    await confirmHostAction(
      { title, message: description, confirm },
      async (current) => {
        const latest = queryClient.getQueryData<ProgramQueue | null>(
          adminQueryKeys.program,
        );
        const episode = latest?.items.find((entry) => entry.id === item.id);
        if (
          latest?.id !== program.id ||
          latest.state !== "active" ||
          latest.revision !== program.revision ||
          latest.currentItemId === item.id ||
          !episode ||
          !samePreparation(item, episode)
        ) {
          setMessage("节目单已更新，请重新选择影片");
          return;
        }
        await applyQueueMutation(
          `prepare:${episode.id}`,
          () => prepareEpisode(latest, episode, adminCsrf),
          prepareEpisodeSuccess(episode),
          { current, refreshTransfers: true },
        );
      },
    );
  }

  function moveItem(
    index: number,
    direction: ProgramQueueMoveRequest["direction"],
  ) {
    if (!program || !adminCsrf) return;
    const move = buildProgramMoveRequest(program, index, direction);
    if (!move) return;
    void applyQueueMutation(
      `move:${move.itemId}`,
      () =>
        api<ProgramQueue>(`/api/v1/admin/program/${program.id}/order`, {
          method: "PUT",
          headers: { "x-csrf-token": adminCsrf },
          body: JSON.stringify(move),
        }),
      "节目顺序已更新",
    );
  }

  async function removeItem(item: ProgramItem) {
    if (
      !program ||
      !adminCsrf ||
      pendingAction ||
      item.playbackState === "current"
    )
      return;
    await confirmHostAction(
      {
        title: "从节目单移除？",
        message: `《${item.displayName}》将移出节目单，不会删除家庭原片。`,
        confirm: "移除节目",
        danger: true,
      },
      async () => {
        const latest = queryClient.getQueryData<ProgramQueue | null>(
          adminQueryKeys.program,
        );
        if (
          latest?.id !== program.id ||
          latest.revision !== program.revision ||
          latest.currentItemId === item.id ||
          !latest.items.some(
            (current) =>
              current.id === item.id && current.playbackState !== "current",
          )
        ) {
          setMessage("节目单已更新，请重新选择影片");
          return;
        }
        await applyQueueMutation(
          `remove:${item.id}`,
          () =>
            api<ProgramQueue>(
              `/api/v1/admin/program/${program.id}/items/${item.id}`,
              {
                method: "DELETE",
                headers: { "x-csrf-token": adminCsrf },
                body: JSON.stringify({ expectedRevision: program.revision }),
              },
            ),
          "节目已移除，家庭原片保持不变",
        );
      },
    );
  }

  function togglePin(item: ProgramItem) {
    if (!program || !adminCsrf) return;
    void applyQueueMutation(
      `pin:${item.id}`,
      () =>
        api<ProgramQueue>(
          `/api/v1/admin/program/${program.id}/items/${item.id}/pin`,
          {
            method: "PATCH",
            headers: { "x-csrf-token": adminCsrf },
            body: JSON.stringify({
              expectedRevision: program.revision,
              pinned: !item.pinned,
            }),
          },
        ),
      item.pinned
        ? "已取消节目单置顶，不影响云端片库的独立置顶"
        : "已置顶，云端缓存不会自动回收",
      { refreshCache: true },
    );
  }

  return (
    <section
      className="program-ledger"
      aria-labelledby="program-title"
      aria-busy={Boolean(pendingAction)}
    >
      <div className="studio-heading">
        <h2 id="program-title" tabIndex={-1}>
          节目单
        </h2>
        {program && (
          <span className="studio-count">{program.items.length}</span>
        )}
        {Boolean(program?.items.length) && (
          <Link
            to="/admin?view=home-library"
            className="studio-inline-link"
            aria-label="添加节目"
          >
            <Icon name="plus" size={18} />
            添加
          </Link>
        )}
      </div>
      <QueryNotice
        loading={queue.isLoading}
        error={queue.error}
        onRetry={() => void queue.refetch()}
        empty={false}
        emptyCopy=""
      />
      {!queue.isLoading && !queue.error && !program?.items.length && (
        <div className="studio-program-empty">
          <span className="studio-empty-icon">
            <Icon name="list" size={28} />
          </span>
          <strong>还没有节目</strong>
          <Link
            to="/admin?view=home-library"
            className="studio-inline-link"
            aria-label="去片库选片"
          >
            从片库选片
            <Icon name="arrow-right" size={17} />
          </Link>
        </div>
      )}
      {program && program.items.length > 0 && (
        <ol className="program-strip">
          {program.items.map((item, index) => {
            const current = item.id === program.currentItemId;
            const notice = programTransferNotice(
              item,
              programTransfer(item, transfers.data ?? []),
            );
            const busy = !!pendingAction || confirming;
            return (
              <li key={item.id} aria-current={current ? "true" : undefined}>
                <span
                  className="studio-order"
                  aria-label={`第 ${item.position + 1} 项`}
                >
                  {current ? (
                    <Icon name="play" size={15} />
                  ) : (
                    String(item.position + 1).padStart(2, "0")
                  )}
                </span>
                <div className="program-item-copy">
                  <strong title={item.displayName}>{item.displayName}</strong>
                  <div className="studio-queue-detail">
                    <span
                      className="studio-state"
                      data-state={notice?.tone ?? item.preparationState}
                    >
                      {notice?.label ?? preparationLabel(item.preparationState)}
                    </span>
                    {notice?.eta && <span>{notice.eta}</span>}
                    {item.transferId &&
                      (notice?.tone === "blocked" ||
                        notice?.tone === "failed" ||
                        (!notice && item.preparationState === "failed")) && (
                        <Link
                          className="studio-inline-link"
                          to="/admin?view=transfers"
                        >
                          查看传输
                        </Link>
                      )}
                    <span>{playbackLabel(item.playbackState)}</span>
                    {item.pinned && <span>已置顶</span>}
                    {program.state === "active" &&
                      !current &&
                      canPrepareEpisode(item) && (
                        <button
                          type="button"
                          className="studio-inline-link"
                          disabled={busy || !adminCsrf}
                          aria-label={`${prepareEpisodeLabel(item)} ${item.displayName}`}
                          onClick={() => void prepareItem(item)}
                        >
                          {pendingAction === `prepare:${item.id}`
                            ? "提交中…"
                            : prepareEpisodeLabel(item)}
                        </button>
                      )}
                  </div>
                  {item.watchCoverage && (
                    <div className="program-coverage">
                      <progress
                        max={100}
                        value={item.watchCoverage.coveredRatio * 100}
                        aria-label={`${item.displayName} 已观看 ${Math.floor(item.watchCoverage.coveredRatio * 100)}%`}
                      />
                      <span>
                        已看 {Math.floor(item.watchCoverage.coveredRatio * 100)}
                        %
                      </span>
                    </div>
                  )}
                </div>
                <div
                  className="program-item-actions"
                  role="group"
                  aria-label={`${item.displayName} 编排操作`}
                >
                  <button
                    type="button"
                    className="icon-button"
                    title="上移"
                    disabled={busy || index === 0}
                    onClick={() => moveItem(index, "up")}
                    aria-label={`上移 ${item.displayName}`}
                  >
                    <Icon name="chevron-up" size={18} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title="下移"
                    disabled={busy || index === program.items.length - 1}
                    onClick={() => moveItem(index, "down")}
                    aria-label={`下移 ${item.displayName}`}
                  >
                    <Icon name="chevron-down" size={18} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title={item.pinned ? "取消节目单置顶" : "在节目单置顶缓存"}
                    disabled={busy}
                    aria-label={`${item.pinned ? "取消置顶" : "缓存置顶"} ${item.displayName}`}
                    aria-pressed={item.pinned}
                    onClick={() => togglePin(item)}
                  >
                    <Icon name="pin" size={17} />
                  </button>
                  <button
                    type="button"
                    className="icon-button studio-trash"
                    title="从节目单移除"
                    aria-label={`移除 ${item.displayName}`}
                    disabled={
                      busy || current || item.playbackState === "current"
                    }
                    onClick={() => void removeItem(item)}
                  >
                    <Icon name="x" size={18} />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export function AdminEdgeView({
  view,
  setMessage,
}: Feedback & {
  view: Exclude<AdminView, "screening">;
}) {
  if (view === "home-library")
    return <HomeLibraryView setMessage={setMessage} />;
  if (view === "cloud-library")
    return <CloudLibraryView setMessage={setMessage} />;
  if (view === "transfers") return <TransfersView setMessage={setMessage} />;
  return <SystemView />;
}

export function catalogSelectionOrder(
  selected: readonly string[],
  selectable: readonly Pick<EdgeCatalogItem, "versionId">[],
) {
  const ranks = new Map(selected.map((id, index) => [id, index + 1]));
  const sorted = selectable
    .map(({ versionId }) => versionId)
    .filter((id) => ranks.has(id));
  const canSort =
    sorted.length === selected.length &&
    sorted.some((id, index) => id !== selected[index]);
  return { ranks, sorted, canSort };
}

// A search result is a partial view, not an assertion that other selections
// no longer exist. Never substitute a newer version under a familiar name.
export function reconcileCatalogPicks(
  picks: readonly EdgeCatalogItem[],
  latest: readonly EdgeCatalogItem[],
  queue: readonly Pick<ProgramItem, "catalogVersionId">[],
) {
  const current = new Map(
    latest.filter((item) => item.id).map((item) => [item.id, item]),
  );
  const queued = new Set(queue.map((item) => item.catalogVersionId));
  return picks.filter((item) => {
    const entry = current.get(item.id);
    return (
      !queued.has(item.versionId) &&
      (!entry ||
        (entry.sourceState === "present" && entry.versionId === item.versionId))
    );
  });
}

export function toggleCatalogGroup(
  previous: readonly EdgeCatalogItem[],
  visible: readonly EdgeCatalogItem[],
  remove: boolean,
) {
  const group = new Set(visible.map((item) => item.versionId));
  const kept = previous.filter((item) => !group.has(item.versionId));
  return remove ? kept : [...kept, ...visible];
}

function HomeLibraryView({ setMessage }: Feedback) {
  const queryClient = useQueryClient();
  const adminCsrf = useSession((state) => state.adminCsrf);
  const accountRole = useSession((state) => state.account?.role);
  const agents = useEdgeAgents();
  const [searchDraft, setSearchDraft] = useState("");
  const [catalogSearch, setCatalogSearch] = useState("");
  const catalog = useInfiniteQuery({
    queryKey: [...adminQueryKeys.edgeCatalog, { search: catalogSearch }],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ limit: "100" });
      if (catalogSearch) query.set("search", catalogSearch);
      if (pageParam) query.set("cursor", pageParam);
      return api<EdgeCatalogPage>(`/api/v1/admin/edge/catalog?${query}`, {
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const queue = useQuery({
    queryKey: adminQueryKeys.program,
    queryFn: ({ signal }) =>
      api<ProgramQueue | null>("/api/v1/admin/program", { signal }),
  });
  const [sourceState, setSourceState] =
    useState<CatalogSourceFilter>("present");
  const [cloudState, setCloudState] = useState<
    "all" | EdgeCatalogItem["cloudState"]
  >("all");
  const [picks, setPicks] = useState<EdgeCatalogItem[]>([]);
  const [review, setReview] = useState(false);
  const [pickWarning, setPickWarning] = useState("");
  const allBox = useRef<HTMLInputElement>(null);
  const selected = picks.map((item) => item.versionId);
  const [adding, setAdding] = useState(false);
  const [pendingScans, setPendingScans] = useState<
    Record<string, PendingCatalogScan>
  >({});
  const [scanMessages, setScanMessages] = useState<Record<string, string>>({});
  const catalogItems = useMemo(
    () => mergeCatalogPages(catalog.data?.pages ?? []),
    [catalog.data?.pages],
  );
  const filtered = useMemo(
    () => filterCatalogItems(catalogItems, "", sourceState, cloudState),
    [catalogItems, cloudState, sourceState],
  );
  const queuedVersions = new Set(
    queue.data?.items.flatMap((item) =>
      item.catalogVersionId ? [item.catalogVersionId] : [],
    ),
  );
  const selectable = filtered.filter(
    (item) =>
      item.sourceState === "present" && !queuedVersions.has(item.versionId),
  );
  const ordered = useMemo(() => mergeCatalogPages([{ items: picks }]), [picks]);
  const { ranks, canSort } = catalogSelectionOrder(selected, ordered);
  const pickedHere = selectable.filter((item) =>
    ranks.has(item.versionId),
  ).length;
  const allVisibleSelected =
    selectable.length > 0 && selectable.length === pickedHere;
  const hiddenCount = selected.length - pickedHere;
  const selectionLocked = adding || queue.isPending || Boolean(queue.error);
  const atLimit = selected.length >= 500;
  const batchLimit = selectable.length + hiddenCount > 500;
  useEffect(() => {
    if (allBox.current)
      allBox.current.indeterminate = !allVisibleSelected && pickedHere > 0;
  }, [allVisibleSelected, pickedHere]);
  useEffect(() => {
    if (!picks.length) setReview(false);
  }, [picks.length]);
  useEffect(() => {
    if (adding || !picks.length) return;
    const valid = reconcileCatalogPicks(
      picks,
      catalogItems,
      queue.data?.items ?? [],
    );
    if (valid.length !== picks.length) {
      setPicks(valid);
      setPickWarning(
        `有 ${picks.length - valid.length} 项已入单或片源发生变化，已移出本次选择。`,
      );
    }
  }, [catalogItems, queue.data?.items, adding, picks]);
  const clearPicks = () => {
    setPicks([]);
    setPickWarning("");
    setReview(false);
  };

  useEffect(() => {
    if (!agents.data) return;
    const completed = agents.data.filter((agent) => {
      const pending = pendingScans[agent.id];
      return (
        pending !== undefined &&
        agent.lastCompleteScanAt !== null &&
        agent.lastCompleteScanAt !== pending.baselineLastCompleteScanAt
      );
    });
    if (completed.length === 0) return;
    setPendingScans((previous) => {
      const next = { ...previous };
      for (const agent of completed) delete next[agent.id];
      return next;
    });
    setScanMessages((previous) => {
      const next = { ...previous };
      for (const agent of completed) {
        next[agent.id] = "目录刷新已完成，影片索引已更新。";
      }
      return next;
    });
  }, [agents.data, pendingScans]);

  async function requestCatalogScan(agent: EdgeAgentSummary) {
    const command = buildCatalogScanRequest(
      accountRole,
      adminCsrf,
      agent,
      Boolean(pendingScans[agent.id]),
    );
    if (!command) {
      if (agent.state === "revoked") {
        setScanMessages((previous) => ({
          ...previous,
          [agent.id]: "Agent 凭据已撤销，无法刷新目录。",
        }));
      }
      return;
    }
    setPendingScans((previous) => ({
      ...previous,
      [agent.id]: {
        baselineLastCompleteScanAt: agent.lastCompleteScanAt,
        state: "submitting",
      },
    }));
    setScanMessages((previous) => ({ ...previous, [agent.id]: "" }));
    try {
      const result = await api<EdgeCatalogRefreshResponse>(
        command.path,
        command.init,
      );
      setPendingScans((previous) => ({
        ...previous,
        [agent.id]: {
          baselineLastCompleteScanAt: agent.lastCompleteScanAt,
          state: result.task.state,
        },
      }));
      setScanMessages((previous) => ({
        ...previous,
        [agent.id]: catalogScanResultCopy(agent, result.task),
      }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeSummary }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeCatalog }),
      ]);
    } catch (error) {
      setPendingScans((previous) => {
        const next = { ...previous };
        delete next[agent.id];
        return next;
      });
      setScanMessages((previous) => ({
        ...previous,
        [agent.id]: mutationErrorCopy(error),
      }));
    }
  }

  async function addSelectedToProgram() {
    if (
      !adminCsrf ||
      selected.length === 0 ||
      selected.length > 500 ||
      selectionLocked
    )
      return;
    const generation = currentSessionGeneration();
    setAdding(true);
    setPickWarning("");
    setMessage("");
    try {
      const next = await api<ProgramQueue>("/api/v1/admin/program/items", {
        method: "POST",
        headers: { "x-csrf-token": adminCsrf },
        body: JSON.stringify({
          expectedRevision: queue.data?.revision ?? 0,
          catalogVersionIds: selected,
        }),
      });
      if (
        generation !== currentSessionGeneration() ||
        useSession.getState().account?.role !== "host"
      )
        return;
      queryClient.setQueryData(adminQueryKeys.program, next);
      setMessage(`已将 ${selected.length} 条影片加入节目单`);
      clearPicks();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeCatalog }),
        queryClient.invalidateQueries({
          queryKey: adminQueryKeys.edgeTransfers,
        }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeSummary }),
      ]);
    } catch (error) {
      if (generation !== currentSessionGeneration()) return;
      const message = mutationErrorCopy(error);
      if (review) setPickWarning(message);
      else setMessage(message);
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.program });
    } finally {
      setAdding(false);
    }
  }

  function toggleVisibleSelection() {
    // Selecting the complete series always uses the natural episode order.
    // Explicit, individual picks retain the order the host chose.
    if (selectionLocked || (batchLimit && !allVisibleSelected)) return;
    setPicks((previous) =>
      toggleCatalogGroup(previous, selectable, allVisibleSelected),
    );
  }

  function applyCatalogSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextSearch = searchDraft.trim();
    if (nextSearch === catalogSearch) {
      void catalog.refetch();
      return;
    }
    setCatalogSearch(nextSearch);
  }

  return (
    <section className="admin-workspace" aria-labelledby="home-library-title">
      <WorkspaceHeading title="家庭片库" id="home-library-title">
        <Link className="studio-inline-link" to="/admin#program-title">
          <Icon name="list" size={19} />
          查看节目单
        </Link>
      </WorkspaceHeading>
      <section className="studio-source" aria-label="家庭服务器">
        <QueryNotice
          loading={agents.isLoading}
          error={agents.error}
          onRetry={() => void agents.refetch()}
          empty={!agents.data?.length}
          emptyCopy="还没有连接家庭服务器。完成注册后即可扫描片库。"
        />
        {agents.data?.map((agent) => {
          const pending = pendingScans[agent.id];
          const hintId = `agent-scan-${agent.id}`;
          const feedback = scanMessages[agent.id] || catalogScanHint(agent);
          return (
            <AgentLine
              key={agent.id}
              agent={agent}
              action={
                <div className="agent-scan-action">
                  <button
                    type="button"
                    className="studio-control"
                    disabled={
                      Boolean(pending) ||
                      agent.state === "revoked" ||
                      accountRole !== "host" ||
                      !adminCsrf
                    }
                    aria-busy={pending?.state === "submitting"}
                    aria-describedby={feedback ? hintId : undefined}
                    onClick={() => void requestCatalogScan(agent)}
                  >
                    <Icon
                      name="refresh"
                      size={17}
                      className={pending ? "studio-rotating" : ""}
                    />
                    {catalogScanButtonLabel(pending)}
                  </button>
                  {feedback && (
                    <p id={hintId} role="status">
                      {feedback}
                    </p>
                  )}
                </div>
              }
            />
          );
        })}
      </section>
      <section className="studio-catalog" aria-label="完整影片索引">
        <form
          className="catalog-toolbar"
          role="search"
          aria-label="筛选家庭片库"
          onSubmit={applyCatalogSearch}
        >
          <label className="studio-search-box">
            <Icon name="search" size={19} />
            <span className="sr-only">搜索</span>
            <input
              type="search"
              value={searchDraft}
              placeholder="搜索片名或路径"
              onChange={(event) => setSearchDraft(event.target.value)}
            />
          </label>
          <label className="studio-select">
            <span>家庭源</span>
            <select
              aria-label="家庭源"
              value={sourceState}
              onChange={(event) =>
                setSourceState(event.target.value as CatalogSourceFilter)
              }
            >
              <option value="all">全部</option>
              <option value="present">当前存在</option>
              <option value="missing">源已缺失</option>
              <option value="changed">源已变化</option>
            </select>
          </label>
          <label className="studio-select">
            <span>云端状态</span>
            <select
              aria-label="云端状态"
              value={cloudState}
              onChange={(event) =>
                setCloudState(
                  event.target.value as "all" | EdgeCatalogItem["cloudState"],
                )
              }
            >
              <option value="all">全部</option>
              <option value="not-requested">仅家庭</option>
              <option value="queued">待传输</option>
              <option value="validating">核验中</option>
              <option value="uploading">上传中</option>
              <option value="processing">处理中</option>
              <option value="ready">云端就绪</option>
              <option value="blocked">空间受限</option>
              <option value="failed">失败</option>
              <option value="evicted">缓存已清</option>
            </select>
          </label>
          <button
            className="studio-control"
            type="submit"
            aria-label="查询服务器"
          >
            <Icon name="search" size={17} />
            <span>搜索</span>
          </button>
        </form>
        {catalogSearch && (
          <button
            type="button"
            className="studio-search-key"
            onClick={() => {
              setSearchDraft("");
              setCatalogSearch("");
            }}
            aria-label="清除已提交的搜索"
          >
            <span>{catalogSearch}</span>
            <Icon name="x" size={16} />
          </button>
        )}
        <div
          className="catalog-selection-bar"
          data-picked={selected.length > 0}
        >
          <label>
            <input
              ref={allBox}
              aria-label="选择当前已加载结果"
              type="checkbox"
              checked={allVisibleSelected}
              disabled={
                selectable.length === 0 ||
                selectionLocked ||
                (!allVisibleSelected && batchLimit)
              }
              onChange={toggleVisibleSelection}
            />
            <span>{catalog.hasNextPage ? "全选已加载" : "全选"}</span>
          </label>
          <span>
            {filtered.length} 部{catalog.hasNextPage ? "已加载" : ""}
          </span>
          {selected.length > 0 && (
            <button
              type="button"
              className="studio-clear catalog-picked"
              aria-haspopup="dialog"
              aria-label={`查看已选 ${selected.length} 部`}
              onClick={() => setReview(true)}
            >
              <Icon name="list" size={17} />
              已选 {selected.length}
            </button>
          )}
          {canSort && (
            <button
              type="button"
              className="studio-clear catalog-sort-wide"
              disabled={selectionLocked}
              onClick={() => setPicks(ordered)}
            >
              已选按列表排序
            </button>
          )}
          {selected.length > 0 && (
            <button
              type="button"
              className="studio-clear catalog-clear-wide"
              onClick={clearPicks}
              disabled={adding}
            >
              清空
            </button>
          )}
          <button
            type="button"
            className="button-primary"
            disabled={
              !selected.length || selected.length > 500 || selectionLocked
            }
            aria-label={
              selected.length
                ? `加入节目单（${selected.length}）`
                : "加入节目单"
            }
            onClick={() =>
              hiddenCount > 0 ? setReview(true) : void addSelectedToProgram()
            }
          >
            <Icon name="plus" size={17} />
            {adding ? "正在添加…" : "加入节目单"}
          </button>
        </div>
        {review && picks.length > 0 && (
          <CatalogReview
            items={picks}
            locked={selectionLocked}
            adding={adding}
            canSort={canSort}
            onSort={() => setPicks(ordered)}
            onRemove={(id) =>
              setPicks((prev) => prev.filter((item) => item.versionId !== id))
            }
            onClose={() => setReview(false)}
            onClear={clearPicks}
            onSubmit={() => void addSelectedToProgram()}
            warning={pickWarning}
          />
        )}
        {(batchLimit || atLimit) && (
          <p className="studio-notice" role="status">
            每次最多加入 500 部，请分批选择。
          </p>
        )}
        {pickWarning && (
          <p className="studio-notice" role="status">
            {pickWarning}
          </p>
        )}
        {queue.isPending && (
          <p className="studio-notice" role="status">
            正在核对已加入节目单的影片…
          </p>
        )}
        {queue.error && (
          <p className="studio-notice" role="alert">
            未能读取节目单。
            <button type="button" onClick={() => void queue.refetch()}>
              重试
            </button>
          </p>
        )}
        <QueryNotice
          loading={catalog.isLoading}
          error={catalog.error}
          onRetry={() => void catalog.refetch()}
          empty={catalogItems.length === 0}
          emptyCopy={
            catalogSearch
              ? "未找到匹配的影片，请更换关键词。"
              : "还没有影片。新文件在两次扫描均稳定后出现。"
          }
        />
        {catalogItems.length > 0 && filtered.length === 0 && (
          <p className="query-notice empty">没有符合筛选条件的影片。</p>
        )}
        {filtered.length > 0 && (
          <div className="edge-file-list selectable-file-list" role="list">
            {filtered.map((item) => {
              const alreadyQueued = queuedVersions.has(item.versionId);
              const disabled =
                item.sourceState !== "present" ||
                alreadyQueued ||
                (atLimit && !ranks.has(item.versionId)) ||
                selectionLocked;
              return (
                <article
                  key={item.versionId}
                  role="listitem"
                  data-selected={ranks.has(item.versionId)}
                >
                  <label className="studio-pick-source">
                    <input
                      type="checkbox"
                      id={`catalog-select-${item.versionId}`}
                      aria-label={`选择 ${item.displayName}`}
                      checked={ranks.has(item.versionId)}
                      disabled={disabled}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setPicks((previous) =>
                          checked
                            ? [...previous, item]
                            : previous.filter(
                                (pick) => pick.versionId !== item.versionId,
                              ),
                        );
                      }}
                    />
                    <FilmSpine identity={item.versionId} />
                  </label>
                  <div className="studio-file-copy">
                    <h3 title={item.displayName}>
                      <label htmlFor={`catalog-select-${item.versionId}`}>
                        {item.displayName}
                      </label>
                    </h3>
                    <p title={item.relativePath} dir="auto">
                      {catalogFolder(item)}
                    </p>
                  </div>
                  <div className="studio-file-origin">
                    {ranks.has(item.versionId) && (
                      <span>本次第 {ranks.get(item.versionId)} 项</span>
                    )}
                    {alreadyQueued && (
                      <span>
                        <Icon name="check" size={15} />
                        已在节目单
                      </span>
                    )}
                    {item.sourceState !== "present" && (
                      <span className="studio-source-missing">
                        {item.sourceState === "changed"
                          ? "源已变化"
                          : "源已缺失"}
                      </span>
                    )}
                  </div>
                  <span className="studio-file-bytes">
                    {formatBytes(item.bytes)}
                  </span>
                  <span className="studio-state" data-state={item.cloudState}>
                    {cloudStateLabel(item.cloudState)}
                  </span>
                </article>
              );
            })}
          </div>
        )}
        {catalog.hasNextPage && (
          <button
            type="button"
            className="studio-control load-more-button"
            disabled={catalog.isFetchingNextPage}
            onClick={() => void catalog.fetchNextPage()}
          >
            <Icon name="chevron-down" size={18} />
            {catalog.isFetchingNextPage ? "正在载入…" : "加载更多影片"}
          </button>
        )}
      </section>
    </section>
  );
}

export function useCacheReplicas(enabled = true) {
  return useQuery({
    queryKey: adminQueryKeys.edgeCache,
    queryFn: ({ signal }) =>
      api<EdgeCacheReplica[]>("/api/v1/admin/edge/cache", { signal }),
    enabled,
    retry: false,
  });
}

function CloudLibraryView({ setMessage }: Feedback) {
  const queryClient = useQueryClient();
  const adminCsrf = useSession((state) => state.adminCsrf);
  const storage = useStorage();
  const { confirming, confirmHostAction } = useHostConfirmation("cloud");
  const [pendingReplica, setPendingReplica] = useState<string | null>(null);
  const cache = useCacheReplicas();
  const location = useLocation();
  const lastFocus = useRef<string | null>(null);
  useEffect(() => {
    if (
      lastFocus.current === location.key ||
      !cache.data ||
      !location.hash.startsWith("#replica-")
    )
      return;
    const target = document.getElementById(location.hash.slice(1));
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      lastFocus.current = location.key;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "center", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [cache.data, location.hash, location.key]);
  const media = useQuery({
    queryKey: adminQueryKeys.media,
    queryFn: ({ signal }) => api<MediaItem[]>("/api/v1/media", { signal }),
  });
  const cachedMediaIds = new Set(
    cache.data?.flatMap((replica) =>
      replica.mediaId ? [replica.mediaId] : [],
    ),
  );

  async function mutateReplica(
    replica: EdgeCacheReplica,
    path: string,
    method: "PATCH" | "POST",
    body: Record<string, unknown>,
    successCopy: string,
  ) {
    if (!adminCsrf || pendingReplica) return;
    setPendingReplica(replica.id);
    setMessage("");
    try {
      await api(path, {
        method,
        headers: { "x-csrf-token": adminCsrf },
        body: JSON.stringify({
          expectedGeneration: replica.generation,
          expectedRowVersion: replica.rowVersion,
          ...body,
        }),
      });
      setMessage(successCopy);
    } catch (error) {
      setMessage(mutationErrorCopy(error));
    } finally {
      setPendingReplica(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeCache }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeSummary }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.program }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.media }),
      ]);
    }
  }

  function toggleReplicaPin(replica: EdgeCacheReplica) {
    void mutateReplica(
      replica,
      `/api/v1/admin/edge/cache/${replica.id}`,
      "PATCH",
      { pinned: !replica.pinned },
      replica.pinned
        ? replica.protectedReason === "manual-and-program-pin"
          ? "已取消缓存置顶，节目单仍置顶"
          : "已取消缓存置顶"
        : "缓存已置顶，不会自动回收",
    );
  }

  async function evictReplica(replica: EdgeCacheReplica) {
    if (pendingReplica || replica.state !== "eligible" || replica.pinned)
      return;
    await confirmHostAction(
      {
        title: "回收云端缓存？",
        message: `系统将先核验《${replica.displayName}》的家庭原片，再删除云端副本。家庭原片不受影响。`,
        confirm: "回收缓存",
        danger: true,
      },
      async () => {
        const latest = queryClient
          .getQueryData<EdgeCacheReplica[]>(adminQueryKeys.edgeCache)
          ?.find((current) => current.id === replica.id);
        if (
          !latest ||
          latest.pinned ||
          latest.state !== "eligible" ||
          latest.generation !== replica.generation ||
          latest.rowVersion !== replica.rowVersion
        ) {
          setMessage("缓存状态已更新，请重新选择副本");
          return;
        }
        await mutateReplica(
          replica,
          `/api/v1/admin/edge/cache/${replica.id}/evict`,
          "POST",
          {},
          "正在核验家庭原片，核验通过后将回收云端副本",
        );
      },
    );
  }

  return (
    <section className="admin-workspace" aria-labelledby="cloud-library-title">
      <WorkspaceHeading title="云端片库" id="cloud-library-title">
        <Link className="studio-inline-link" to="/admin#media-title">
          <Icon name="upload" size={18} />
          上传影片
        </Link>
      </WorkspaceHeading>
      <StorageLedger
        storage={storage.data}
        loading={storage.isLoading}
        error={storage.error}
        onRetry={() => void storage.refetch()}
      />
      <div className="studio-cloud-shelves">
        <section className="cloud-media-ledger">
          <div className="studio-heading">
            <h2>云端影片</h2>
            {media.data && (
              <span className="studio-count">{media.data.length}</span>
            )}
          </div>
          <QueryNotice
            loading={media.isLoading}
            error={media.error}
            onRetry={() => void media.refetch()}
            empty={!media.data?.length}
            emptyCopy="云端还没有影片。你可以从设备上传，或从家庭片库选片。"
          />
          {media.data && media.data.length > 0 && (
            <div className="edge-file-list cloud-media-list" role="list">
              {media.data.map((item) => (
                <article key={item.id} role="listitem">
                  <FilmSpine identity={item.id} />
                  <div className="studio-file-copy">
                    <h3 title={item.displayName}>{item.displayName}</h3>
                    <p>
                      {cache.data && !cache.error
                        ? cachedMediaIds.has(item.id)
                          ? "家庭片库缓存"
                          : "常驻入库"
                        : "来源待确认"}{" "}
                      · {formatBytes(item.bytes)}
                    </p>
                  </div>
                  <span className="studio-state" data-state={item.state}>
                    {mediaStateLabel(item.state)}
                  </span>
                </article>
              ))}
            </div>
          )}
        </section>
        <section className="cloud-replicas">
          <div className="studio-heading">
            <h2>家庭片库副本</h2>
            {cache.data && (
              <span className="studio-count">{cache.data.length}</span>
            )}
          </div>
          <QueryNotice
            loading={cache.isLoading}
            error={cache.error}
            onRetry={() => void cache.refetch()}
            empty={!cache.data?.length}
            emptyCopy="还没有家庭片库缓存。常驻影片不会被自动清理。"
          />
          {cache.data && cache.data.length > 0 && (
            <div className="replica-grid">
              {cache.data.map((replica) => {
                const canEvict =
                  replica.state === "eligible" && !replica.pinned;
                return (
                  <article
                    key={replica.id}
                    id={`replica-${replica.id}`}
                    tabIndex={-1}
                    aria-busy={pendingReplica === replica.id}
                  >
                    <div className="studio-file-copy">
                      <h3 title={replica.displayName}>{replica.displayName}</h3>
                      <p>
                        {formatBytes(replica.bytes)} ·{" "}
                        {replicaProtectionLabel(replica)}
                      </p>
                      {(replica.protectedReason === "program-pin" ||
                        replica.protectedReason ===
                          "manual-and-program-pin") && (
                        <Link
                          className="studio-inline-link"
                          to="/admin#program-title"
                        >
                          去节目单取消置顶
                          <Icon name="arrow-right" size={16} />
                        </Link>
                      )}
                    </div>
                    <div className="replica-actions">
                      <button
                        type="button"
                        className="studio-control"
                        disabled={
                          Boolean(pendingReplica) ||
                          confirming ||
                          replica.state === "evicted"
                        }
                        onClick={() => toggleReplicaPin(replica)}
                        title={
                          replica.pinned
                            ? "仅取消缓存页置顶"
                            : "在缓存页独立置顶"
                        }
                        aria-pressed={replica.pinned}
                      >
                        <Icon name="pin" size={16} />
                        {replica.pinned ? "取消置顶" : "缓存置顶"}
                      </button>
                      <button
                        type="button"
                        className="studio-control studio-danger-action"
                        disabled={
                          Boolean(pendingReplica) || confirming || !canEvict
                        }
                        onClick={() => void evictReplica(replica)}
                        title={
                          canEvict
                            ? "核验家庭源后回收云端缓存"
                            : "仅可回收且未置顶的缓存可操作"
                        }
                      >
                        安全回收
                      </button>
                    </div>
                    <details className="studio-verification">
                      <summary>核验记录</summary>
                      <p>
                        来源核验：{formatDate(replica.sourceVerifiedAt)} · 第{" "}
                        {replica.generation} 代 · 版本 {replica.rowVersion}
                      </p>
                    </details>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}

function TransfersView({ setMessage }: Feedback) {
  const queryClient = useQueryClient();
  const adminCsrf = useSession((state) => state.adminCsrf);
  const { confirming, confirmHostAction } = useHostConfirmation("transfers");
  const [filter, setFilter] = useState<"all" | "active" | "attention">("all");
  const [pendingTransfer, setPendingTransfer] = useState<string | null>(null);
  const transfers = useQuery({
    ...transferQuery,
    refetchInterval: 15_000,
  });

  async function mutateTransfer(
    transfer: EdgeTransfer,
    action: "cancel" | "retry",
  ) {
    if (!adminCsrf || pendingTransfer) return;
    if (action === "cancel") {
      if (!canCancelTransfer(transfer.state)) return;
      await confirmHostAction(
        {
          title: "取消这次传输？",
          message: `《${transfer.displayName}》将停止上传。家庭原片不会被删除。`,
          confirm: "取消传输",
          danger: true,
        },
        async () => {
          const latest = queryClient
            .getQueryData<EdgeTransfer[]>(adminQueryKeys.edgeTransfers)
            ?.find((item) => item.id === transfer.id);
          if (
            !latest ||
            !canCancelTransfer(latest.state) ||
            latest.attempts !== transfer.attempts
          ) {
            setMessage("传输状态已变化，未执行取消");
            return;
          }
          await submitTransfer(transfer, "cancel");
        },
      );
      return;
    }
    await submitTransfer(transfer, action);
  }

  async function submitTransfer(
    transfer: EdgeTransfer,
    action: "cancel" | "retry",
  ) {
    if (!adminCsrf || pendingTransfer) return;
    setPendingTransfer(transfer.id);
    setMessage("");
    try {
      await api(`/api/v1/admin/edge/transfers/${transfer.id}/${action}`, {
        method: "POST",
        headers: { "x-csrf-token": adminCsrf },
      });
      setMessage(action === "cancel" ? "已提交取消请求" : "已重新加入传输队列");
    } catch (error) {
      setMessage(mutationErrorCopy(error));
    } finally {
      setPendingTransfer(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: adminQueryKeys.edgeTransfers,
        }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeCatalog }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.program }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.edgeSummary }),
      ]);
    }
  }

  const visible = transfers.data?.filter(
    (transfer) =>
      filter === "all" ||
      (filter === "active"
        ? activeTransfers.has(transfer.state)
        : attentionTransfers.has(transfer.state)),
  );
  return (
    <section className="admin-workspace" aria-labelledby="transfers-title">
      <WorkspaceHeading title="传输" id="transfers-title">
        <button
          type="button"
          className="studio-inline-link"
          onClick={() => void transfers.refetch()}
          disabled={transfers.isFetching}
        >
          <Icon
            name="refresh"
            className={transfers.isFetching ? "studio-rotating" : ""}
            size={18}
          />
          刷新
        </button>
      </WorkspaceHeading>
      <section className="transfer-ledger" aria-label="传输任务">
        <div className="studio-filter-row">
          <div
            className="studio-filter"
            role="group"
            aria-label="按传输状态筛选"
          >
            {(
              [
                ["all", "全部"],
                ["active", "进行中"],
                ["attention", "需处理"],
              ] as const
            ).map(([id, label]) => (
              <button
                type="button"
                key={id}
                aria-pressed={id === filter}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {visible && <span>{visible.length} 项任务</span>}
        </div>
        <QueryNotice
          loading={transfers.isLoading}
          error={transfers.error}
          onRetry={() => void transfers.refetch()}
          empty={!visible?.length}
          emptyCopy={
            !transfers.data?.length
              ? "还没有传输任务，加入节目单后会在这里显示。"
              : "没有符合条件的任务。"
          }
        />
        {!!visible?.length && (
          <div className="transfer-list" role="list">
            {visible.map((transfer) => {
              const percent =
                transfer.declaredBytes > 0
                  ? Math.min(
                      100,
                      (transfer.transferredBytes / transfer.declaredBytes) *
                        100,
                    )
                  : 0;
              const cancellable = canCancelTransfer(transfer.state);
              const retryable = retryableTransfers.has(transfer.state);
              return (
                <article
                  key={transfer.id}
                  role="listitem"
                  aria-busy={pendingTransfer === transfer.id}
                >
                  <div
                    className="studio-transfer-icon"
                    data-error={attentionTransfers.has(transfer.state)}
                    data-done={transfer.state === "ready"}
                  >
                    <Icon
                      name={
                        attentionTransfers.has(transfer.state)
                          ? "alert"
                          : transfer.state === "ready"
                            ? "check"
                            : transfer.state === "cancelled"
                              ? "x"
                              : "transfer"
                      }
                      size={21}
                    />
                  </div>
                  <div className="studio-transfer-info">
                    <div className="transfer-title">
                      <strong>{transfer.displayName}</strong>
                      <span
                        className="studio-state"
                        data-state={transfer.state}
                      >
                        {transferStateLabel(transfer.state)}
                      </span>
                    </div>
                    <progress
                      max={100}
                      value={percent}
                      aria-label={`${transfer.displayName} 传输进度`}
                    />
                    <div className="transfer-metrics">
                      <span>{percent.toFixed(1)}%</span>
                      <span>
                        {formatBytes(transfer.transferredBytes)} /{" "}
                        {formatBytes(transfer.declaredBytes)}
                      </span>
                      {activeTransfers.has(transfer.state) &&
                        !!transfer.speedBytesPerSecond && (
                          <span>
                            {formatBytes(transfer.speedBytesPerSecond)}/s
                          </span>
                        )}
                      {activeTransfers.has(transfer.state) &&
                        transfer.etaSeconds !== null && (
                          <span>约 {formatEta(transfer.etaSeconds)}</span>
                        )}
                      <span>
                        尝试 {transfer.attempts} / {transfer.maxAttempts}
                      </span>
                    </div>
                    {transfer.errorMessage && (
                      <p role="alert">{transfer.errorMessage}</p>
                    )}
                    {transfer.state === "blocked_storage" && (
                      <div className="transfer-metrics">
                        <span>腾出空间后，请手动点击「重新排队」。</span>
                        <Link
                          className="studio-inline-link"
                          to="/admin?view=cloud-library"
                        >
                          管理云端缓存
                          <Icon name="arrow-right" size={16} />
                        </Link>
                      </div>
                    )}
                  </div>
                  {(cancellable || retryable) && (
                    <div className="transfer-actions">
                      {cancellable && (
                        <button
                          type="button"
                          className="studio-control studio-danger-action"
                          disabled={Boolean(pendingTransfer) || confirming}
                          onClick={() =>
                            void mutateTransfer(transfer, "cancel")
                          }
                        >
                          取消传输
                        </button>
                      )}
                      {retryable && (
                        <button
                          type="button"
                          className="studio-control"
                          disabled={Boolean(pendingTransfer) || confirming}
                          onClick={() => void mutateTransfer(transfer, "retry")}
                        >
                          <Icon name="refresh" size={16} />
                          重新排队
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}

const cancellableTransfers = new Set<EdgeTransfer["state"]>([
  "queued",
  "leased",
  "validating",
  "uploading",
]);
const retryableTransfers = new Set<EdgeTransfer["state"]>([
  "blocked_storage",
  "source_missing",
  "source_changed",
  "permission_denied",
  "failed",
]);
const activeTransfers = new Set<EdgeTransfer["state"]>([
  ...cancellableTransfers,
  "received",
  "processing",
  "cancel_requested",
]);
const attentionTransfers = new Set<EdgeTransfer["state"]>([
  ...retryableTransfers,
  "incompatible",
]);
function canCancelTransfer(state: EdgeTransfer["state"]) {
  return cancellableTransfers.has(state);
}

function SystemView() {
  const agents = useEdgeAgents();
  const storage = useStorage();
  return (
    <section className="admin-workspace" aria-labelledby="system-title">
      <WorkspaceHeading title="系统" id="system-title">
        <Link
          to="/diagnostics"
          state={{ returnTo: "/admin?view=system" }}
          className="studio-inline-link"
        >
          <Icon name="activity" size={18} />
          连接诊断
        </Link>
      </WorkspaceHeading>
      <div className="studio-system">
        <section className="studio-system-agents">
          <div className="studio-heading">
            <h2>家庭服务器</h2>
          </div>
          <QueryNotice
            loading={agents.isLoading}
            error={agents.error}
            onRetry={() => void agents.refetch()}
            empty={!agents.data?.length}
            emptyCopy="还没有连接家庭服务器。"
          />
          {agents.data?.map((agent) => (
            <AgentLine key={agent.id} agent={agent} />
          ))}
        </section>
        <StorageLedger
          storage={storage.data}
          loading={storage.isLoading}
          error={storage.error}
          onRetry={() => void storage.refetch()}
          compact
        />
      </div>
      <Link
        className="studio-settings-link"
        to="/settings"
        state={{ returnTo: "/admin?view=system" }}
      >
        <Icon name="sliders" size={22} />
        <span>声音与设备</span>
        <Icon name="chevron-right" size={20} />
      </Link>
    </section>
  );
}

function useEdgeAgents() {
  return useQuery({
    queryKey: adminQueryKeys.edgeSummary,
    queryFn: ({ signal }) =>
      api<EdgeAdminSummary>("/api/v1/admin/edge/summary", { signal }),
    select: (summary) => summary.agents,
    refetchInterval: 30_000,
  });
}

function useStorage() {
  return useQuery({
    queryKey: adminQueryKeys.edgeSummary,
    queryFn: ({ signal }) =>
      api<EdgeAdminSummary>("/api/v1/admin/edge/summary", { signal }),
    select: (summary) => summary.storage,
    refetchInterval: 30_000,
  });
}

function WorkspaceHeading({
  title,
  id,
  children,
}: {
  title: string;
  id: string;
  children?: ReactNode;
}) {
  return (
    <header className="studio-workspace-heading">
      <h1 id={id}>{title}</h1>
      {children}
    </header>
  );
}

function QueryNotice({
  onRetry,
  loading,
  error,
  empty,
  emptyCopy,
}: {
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  empty: boolean;
  emptyCopy: string;
}) {
  if (loading)
    return (
      <p className="studio-skeleton" role="status">
        <span className="sr-only">正在读取服务器记录…</span>
        <i aria-hidden="true" />
        <i aria-hidden="true" />
      </p>
    );
  if (error)
    return (
      <p className="query-notice error" role="alert">
        读取失败，请稍后重试。
        <button type="button" onClick={onRetry}>
          重新加载
        </button>
      </p>
    );
  if (empty)
    return (
      <div className="query-notice empty">
        <Icon name="film" size={24} />
        <p>{emptyCopy}</p>
      </div>
    );
  return null;
}

function AgentLine({
  agent,
  action,
}: {
  agent: EdgeAgentSummary;
  action?: ReactNode;
}) {
  return (
    <article className="agent-line">
      <div className="studio-agent-summary">
        <span className="studio-server-icon">
          <Icon name="server" size={22} />
        </span>
        <div>
          <h3>{agent.displayName}</h3>
          <p>
            <span className="studio-dot" data-on={agent.state === "online"} />
            {agent.state === "online"
              ? "在线"
              : agent.state === "revoked"
                ? "凭据已撤销"
                : agent.state === "stale"
                  ? "心跳超时"
                  : "离线"}
          </p>
        </div>
      </div>
      <dl className="studio-agent-stats">
        <div>
          <dt>影片</dt>
          <dd>{agent.catalogItemCount} 部</dd>
        </div>
        <div>
          <dt>最近扫描</dt>
          <dd>{formatDate(agent.lastCompleteScanAt)}</dd>
        </div>
        <div>
          <dt>最近心跳</dt>
          <dd>{formatDate(agent.lastSeenAt)}</dd>
        </div>
        <div>
          <dt>凭据到期</dt>
          <dd>{formatCredentialExpiry(agent)}</dd>
        </div>
      </dl>
      {action}
      {agent.credentialExpiringSoon && (
        <p className="credential-warning" role="status">
          家庭服务器凭据将在 14 天内到期，请尽快更新。
        </p>
      )}
    </article>
  );
}

function catalogScanButtonLabel(pending: PendingCatalogScan | undefined) {
  if (!pending) return "立即刷新目录";
  if (pending.state === "submitting") return "正在提交…";
  if (pending.state === "leased") return "正在扫描目录";
  return "等待扫描完成";
}

function catalogScanHint(agent: EdgeAgentSummary) {
  if (agent.state === "revoked") {
    return "凭据已撤销；需先完成 Agent 凭据轮换。";
  }
  if (agent.state === "offline" || agent.state === "stale") {
    return "Agent 当前离线；仍可先排队，恢复在线后会自动领取。";
  }
  return "";
}

function catalogScanResultCopy(
  agent: EdgeAgentSummary,
  result: EdgeCatalogRefreshResponse["task"],
) {
  if (result.deduplicated) {
    return agent.state === "online"
      ? "已有目录刷新任务正在排队或执行，无需重复提交。"
      : "已有目录刷新任务在队列中；Agent 恢复在线后会自动领取。";
  }
  if (result.state === "leased") {
    return "Agent 已领取目录刷新任务；完成后索引会自动更新。";
  }
  if (agent.state === "offline" || agent.state === "stale") {
    return "目录刷新已排队；Agent 当前离线，恢复在线后会自动领取。";
  }
  return "目录刷新已排队；Agent 将主动领取，完成后列表会自动更新。";
}

function StorageLedger({
  onRetry,
  storage,
  loading,
  error,
  compact = false,
}: {
  storage: CloudStorageSummary | undefined;
  onRetry: () => void;
  loading: boolean;
  error: Error | null;
  compact?: boolean;
}) {
  const available = storage
    ? Math.max(
        0,
        Math.min(
          100,
          (storage.freeBytes / Math.max(1, storage.capacityBytes)) * 100,
        ),
      )
    : 0;
  const floor = storage
    ? Math.min(
        100,
        (storage.safetyFloorBytes / Math.max(1, storage.capacityBytes)) * 100,
      )
    : 0;
  return (
    <section className={`storage-ledger${compact ? " compact" : ""}`}>
      <div className="studio-heading">
        <h2>云端空间</h2>
        {storage && (
          <span className="studio-storage-capacity">
            共 {formatBytes(storage.capacityBytes)}
          </span>
        )}
      </div>
      <QueryNotice
        loading={loading}
        error={error}
        onRetry={onRetry}
        empty={!storage}
        emptyCopy="暂无容量数据。"
      />
      {storage && (
        <>
          <div className="studio-meter" data-low={available <= floor}>
            <div className="studio-free">
              <strong>{formatBytes(storage.freeBytes)}</strong>可用
            </div>
            <div
              className="storage-scale"
              role="meter"
              aria-label="云端可用空间"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(available)}
              aria-valuetext={`可用 ${formatBytes(storage.freeBytes)}，安全底线 ${formatBytes(storage.safetyFloorBytes)}`}
            >
              <i style={{ width: `${available}%` }} />
              <b style={{ left: `${floor}%` }} />
            </div>
            <p>
              <i />
              安全底线 {formatBytes(storage.safetyFloorBytes)}
            </p>
          </div>
          <dl className="studio-storage-detail">
            <div>
              <dt>常驻影片</dt>
              <dd>{formatBytes(storage.permanentMediaBytes)}</dd>
            </div>
            <div>
              <dt>家庭缓存</dt>
              <dd>{formatBytes(storage.edgeCacheBytes)}</dd>
            </div>
            <div>
              <dt>传输预留</dt>
              <dd>{formatBytes(storage.reservedBytes)}</dd>
            </div>
            <div>
              <dt>处理中</dt>
              <dd>{formatBytes(storage.inFlightBytes)}</dd>
            </div>
          </dl>
        </>
      )}
    </section>
  );
}

function mutationErrorCopy(error: unknown) {
  if (error instanceof ApiError) {
    if (
      error.code === "PROGRAM_REVISION_CONFLICT" ||
      error.code === "EDGE_CACHE_CAS_CONFLICT"
    ) {
      return `${error.message}；已刷新服务器最新状态，请重试`;
    }
    return error.message;
  }
  return "操作失败，请稍后重试";
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}
function formatEta(seconds: number) {
  return seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分钟`;
}
function formatDate(value: string | null) {
  return value
    ? new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(value))
    : "尚无";
}
function formatCredentialExpiry(agent: EdgeAgentSummary) {
  if (agent.state === "revoked") return "已撤销";
  if (!agent.credentialExpiresAt) return "未设置到期日";
  const expires = new Date(agent.credentialExpiresAt);
  const date = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(expires);
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(expires);
  return (
    <>
      <span>{date}</span> <span>{time}</span>
    </>
  );
}
function catalogFolder(item: EdgeCatalogItem) {
  // The edge agent already uses the basename as the display name.
  const path = item.relativePath;
  const separator = path.lastIndexOf("/");
  if (path.slice(separator + 1) !== item.displayName) return path;
  return separator < 0 ? "根目录" : path.slice(0, separator);
}
function preparationLabel(value: ProgramItem["preparationState"]) {
  return (
    {
      pending: "待准备",
      queued: "已排队",
      validating: "核验来源",
      uploading: "上传中",
      processing: "处理中",
      ready: "已就绪",
      blocked: "空间阻塞",
      failed: "准备失败",
      evicted: "缓存已清",
    } as const
  )[value];
}
function playbackLabel(value: ProgramItem["playbackState"]) {
  return (
    {
      upcoming: "待放映",
      current: "正在放映",
      completed: "已看完",
      incomplete: "未看完",
      removed: "已移除",
    } as const
  )[value];
}
function cloudStateLabel(value: EdgeCatalogItem["cloudState"]) {
  return (
    {
      "not-requested": "仅家庭",
      queued: "待传输",
      validating: "核验中",
      uploading: "上传中",
      processing: "处理中",
      ready: "云端就绪",
      blocked: "空间阻塞",
      failed: "失败",
      evicted: "缓存已清",
    } as const
  )[value];
}
function replicaProtectionLabel(replica: EdgeCacheReplica) {
  switch (replica.protectedReason) {
    case "manual-pin":
      return "缓存已置顶，可在此取消";
    case "program-pin":
      return "节目单已置顶";
    case "manual-and-program-pin":
      return "缓存和节目单均已置顶，需分别取消";
    case "program-window":
      return "节目单自动保护中，移出播放范围后自动解除";
    default:
      return replica.protectedReason ?? replicaStateLabel(replica.state);
  }
}
function replicaStateLabel(value: EdgeCacheReplica["state"]) {
  return (
    {
      ready: "已就绪",
      protected: "受节目保护",
      eligible: "可回收",
      verifying_source: "正在核验家庭来源",
      evicting: "正在回收",
      evicted: "已回收",
      recovery_blocked: "恢复受阻",
    } as const
  )[value];
}
function transferStateLabel(value: EdgeTransfer["state"]) {
  return (
    {
      queued: "等待家庭服务器",
      leased: "任务已领取",
      validating: "核验完整性",
      uploading: "上传中",
      received: "云端已接收",
      processing: "检片处理中",
      ready: "云端就绪",
      blocked_storage: "空间不足",
      source_missing: "家庭源已缺失",
      source_changed: "家庭源已变化",
      permission_denied: "无法读取源",
      cancel_requested: "等待取消",
      cancelled: "已取消",
      incompatible: "影片不兼容",
      failed: "传输失败",
      evicted: "缓存已清",
    } as const
  )[value];
}
function mediaStateLabel(value: MediaItem["state"]) {
  return (
    {
      scanning: "检片中",
      compatible: "兼容",
      published: "可放映",
      incompatible: "不兼容",
      failed: "处理失败",
    } as const
  )[value];
}
