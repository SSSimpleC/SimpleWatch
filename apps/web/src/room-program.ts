import type {
  ActivateProgramQueueItemCommand,
  EdgeTransfer,
  PlaybackProgress,
  ProgramQueue,
  ProgramQueueItem,
} from "@simplewatch/contracts";

import type { RoomSnapshot } from "./api.js";

export type DepartureDecision = "confirm-complete" | "continue-incomplete";

interface PendingSelection {
  readonly mediaId: string;
  readonly displayName: string;
  readonly expectedRoomRevision: number;
  readonly playNow?: boolean;
}

export type PendingProgramActivation = PendingSelection &
  (
    | {
        readonly programQueueId: string;
        readonly programItemId: string;
        readonly resumeHistoryId?: string;
        readonly restartHistoryId?: string;
      }
    | { readonly programQueueId: null; readonly programItemId: null }
  );

export interface ProgramRelayStatus {
  readonly label: string;
  readonly eta: string | null;
  readonly tone: "waiting" | "working" | "ready" | "blocked" | "failed";
}

interface SequenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function formatMediaTime(value: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

export function shouldLoadHostProgram(
  isHost: boolean,
  adminCsrf: string | null,
): boolean {
  return isHost && Boolean(adminCsrf);
}

export function buildProgramActivationCommand(
  queue: Pick<ProgramQueue, "id">,
  item: Pick<ProgramQueueItem, "id">,
  departureDecision?: DepartureDecision,
): ActivateProgramQueueItemCommand {
  return {
    kind: "activate-queue-item",
    programQueueId: queue.id,
    programItemId: item.id,
    ...(departureDecision ? { departureDecision } : {}),
  };
}

export function currentProgramItem(
  queue: ProgramQueue | null | undefined,
  mediaId: string | null | undefined,
): ProgramQueueItem | null {
  if (!queue?.currentItemId || !mediaId) return null;
  return (
    queue.items.find(
      (item) =>
        item.id === queue.currentItemId &&
        item.mediaId === mediaId &&
        item.playbackState === "current",
    ) ?? null
  );
}

/** Resolve the first unfinished successor in programme order, never in
 * search-result order or by whichever upload happened to finish first. */
export function nextProgramItem(
  queue: ProgramQueue | null | undefined,
  playingItemId: string | null,
): ProgramQueueItem | undefined {
  if (
    !queue ||
    queue.state !== "active" ||
    !playingItemId ||
    playingItemId !== queue.currentItemId
  )
    return;
  const current = queue.items.find(
    (item) => item.id === playingItemId && item.playbackState === "current",
  );
  if (!current) return;
  return queue.items.find(
    (item) =>
      item.position > current.position &&
      (item.playbackState === "upcoming" ||
        item.playbackState === "incomplete"),
  );
}

export function programTransferNotice(
  item: ProgramQueueItem,
  transfer: EdgeTransfer | undefined,
): ProgramRelayStatus | null {
  if (item.preparationState === "ready") return null;
  if (
    transfer &&
    (transfer.id !== item.transferId ||
      !item.catalogVersionId ||
      transfer.catalogVersionId !== item.catalogVersionId)
  )
    transfer = undefined;
  if (transfer?.state === "cancel_requested")
    return { label: "取消中", tone: "waiting", eta: null };
  if (transfer?.state === "cancelled")
    return { label: "传输已取消", tone: "waiting", eta: null };
  if (item.preparationState === "evicted") return null;
  if (transfer?.state === "blocked_storage")
    return { label: "云端空间不足", tone: "blocked", eta: null };
  // The queue only stores milestones. Progress lives on the exact linked
  // transfer; even a finished upload does not make the film playable.
  if (transfer) {
    switch (transfer.state) {
      case "source_missing":
        return { label: "家庭原片已移走", tone: "failed", eta: null };
      case "source_changed":
        return { label: "家庭原片已更新", tone: "failed", eta: null };
      case "permission_denied":
        return { label: "无法读取原片", tone: "failed", eta: null };
      case "incompatible":
        return { label: "原片格式不兼容", tone: "failed", eta: null };
      case "failed":
        return { label: "传输失败", tone: "failed", eta: null };
    }
    if (item.preparationState === "failed") return null;
    switch (transfer.state) {
      case "leased":
      case "validating":
        return { label: "正在核验家庭原片", tone: "working", eta: null };
      case "uploading": {
        const {
          declaredBytes: total,
          transferredBytes: sent,
          etaSeconds,
        } = transfer;
        if (total > 0 && sent >= total)
          return { label: "上传完成，等待核验", tone: "working", eta: null };
        const percent =
          total > 0
            ? ` ${Math.min(99, Math.floor((sent / total) * 100))}%`
            : "";
        return {
          label: `正在传往云端${percent}`,
          tone: "working",
          eta:
            etaSeconds != null && etaSeconds > 0
              ? `约 ${formatEta(etaSeconds)}传完`
              : null,
        };
      }
      case "received":
      case "processing":
        return { label: "云端正在整理", tone: "working", eta: null };
      case "ready":
        return { label: "正在关联云片", tone: "working", eta: null };
    }
  }
  if (item.preparationState === "blocked")
    return { label: "云端空间不足", tone: "blocked", eta: null };
  return null;
}

// The programme poll stays live: automatic preparation can bind a new job
// without a host action. Failed and evicted rows may still carry cancellation
// or retry information that isn't represented in the queue itself.
export function needsProgramTransfers(queue: ProgramQueue | null | undefined) {
  return (
    queue?.state === "active" &&
    queue.items.some(
      (item) =>
        item.playbackState !== "removed" &&
        item.preparationState !== "ready" &&
        Boolean(item.transferId && item.catalogVersionId),
    )
  );
}

export type ProgramTransfers =
  | readonly EdgeTransfer[]
  | ReadonlyMap<string, EdgeTransfer>;

export function indexProgramTransfers(
  transfers: readonly EdgeTransfer[] | undefined,
) {
  const index = new Map<string, EdgeTransfer>();
  for (const transfer of transfers ?? []) index.set(transfer.id, transfer);
  return index;
}

export function programTransfer(
  item: ProgramQueueItem,
  transfers: ProgramTransfers,
) {
  if (!item.transferId || !item.catalogVersionId) return;
  const transfer =
    "get" in transfers
      ? transfers.get(item.transferId)
      : transfers.find((candidate) => candidate.id === item.transferId);
  return transfer?.catalogVersionId === item.catalogVersionId
    ? transfer
    : undefined;
}

export function programRelayStatus(
  item: ProgramQueueItem,
  transfers: ProgramTransfers,
): ProgramRelayStatus {
  if (item.preparationState === "ready") {
    if (!item.mediaId)
      return { label: "等待媒体同步", tone: "waiting", eta: null };
    return { label: "云端已就绪", eta: "可立即切换", tone: "ready" };
  }
  const transfer = programTransfer(item, transfers);
  const notice = programTransferNotice(item, transfer);
  if (notice) return notice;
  const states: Record<
    ProgramQueueItem["preparationState"],
    Omit<ProgramRelayStatus, "eta">
  > = {
    pending: { label: "待准备", tone: "waiting" },
    queued: { label: "等待家庭服务器", tone: "waiting" },
    validating: { label: "正在核验家庭原片", tone: "working" },
    uploading: { label: "正在传往云端", tone: "working" },
    processing: { label: "云端正在整理", tone: "working" },
    ready: { label: "云端已就绪", tone: "ready" },
    blocked: { label: "云端空间不足", tone: "blocked" },
    failed: { label: "准备失败", tone: "failed" },
    evicted: { label: "缓存已回收", tone: "waiting" },
  };
  return { ...states[item.preparationState], eta: null };
}

export function playbackStateLabel(
  state: ProgramQueueItem["playbackState"],
): string {
  return (
    {
      upcoming: "待放映",
      current: "正在放映",
      completed: "已看完",
      incomplete: "保留未完",
      removed: "已移除",
    } as const
  )[state];
}

export function nextPlaybackSequence(
  roomId: string,
  fallback: number,
  storage: SequenceStorage | null,
  now = Date.now(),
): number {
  const key = `simplewatch.playback-progress-sequence:${roomId}`;
  let persisted = 0;
  try {
    persisted = Number(storage?.getItem(key) ?? 0);
  } catch {
    persisted = 0;
  }
  const next = Math.max(
    Number.isSafeInteger(fallback) ? fallback + 1 : 1,
    Number.isSafeInteger(persisted) ? persisted + 1 : 1,
    Math.floor(now),
  );
  try {
    storage?.setItem(key, String(next));
  } catch {
    // Private browsing and exhausted storage must not stop progress reporting.
  }
  return next;
}

export function buildPlaybackProgress(input: {
  readonly isHost: boolean;
  readonly queue: ProgramQueue | null | undefined;
  readonly snapshot: RoomSnapshot | null | undefined;
  readonly sequence: number;
  readonly positionSec: number;
  readonly sampledAtClientMs: number;
  readonly playingOverride?: boolean;
}): PlaybackProgress | null {
  const item = currentProgramItem(input.queue, input.snapshot?.media?.id);
  const transport = input.snapshot?.transport;
  if (
    !input.isHost ||
    !item ||
    !input.queue ||
    !input.snapshot?.media ||
    input.snapshot.mode !== "vod" ||
    !transport
  ) {
    return null;
  }
  return {
    programQueueId: input.queue.id,
    programItemId: item.id,
    mediaId: input.snapshot.media.id,
    roomRevision: input.snapshot.revision,
    sequence: input.sequence,
    positionSec: Math.max(0, input.positionSec),
    playing: input.playingOverride ?? transport.state === "playing",
    rate: transport.rate,
    sampledAtClientMs: input.sampledAtClientMs,
  };
}

export function departureCoverageRatio(details: unknown): number | null {
  if (!details || typeof details !== "object" || !("coveredRatio" in details))
    return null;
  const ratio = (details as { coveredRatio?: unknown }).coveredRatio;
  return typeof ratio === "number" && Number.isFinite(ratio)
    ? Math.min(1, Math.max(0, ratio))
    : null;
}

export class PendingProgramCommands {
  private readonly activations = new Map<string, PendingProgramActivation>();

  public track(commandId: string, activation: PendingProgramActivation): void {
    this.activations.set(commandId, activation);
  }

  public take(
    commandId: string | null | undefined,
  ): PendingProgramActivation | null {
    if (!commandId) return null;
    const activation = this.activations.get(commandId) ?? null;
    if (activation) this.activations.delete(commandId);
    return activation;
  }

  public resolveSnapshot(snapshot: {
    readonly revision: number;
    readonly media: { readonly id: string } | null;
    readonly cause?: { readonly commandId: string } | undefined;
  }): boolean {
    let resolved = false;
    for (const [commandId, activation] of this.activations) {
      if (
        (!snapshot.cause || snapshot.cause.commandId === commandId) &&
        snapshot.revision > activation.expectedRoomRevision &&
        snapshot.media?.id === activation.mediaId
      ) {
        this.activations.delete(commandId);
        resolved = true;
      }
    }
    return resolved;
  }

  public clear(): void {
    this.activations.clear();
  }
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} 秒后`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} 分钟后`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.ceil((seconds % 3600) / 60);
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟后` : `${hours} 小时后`;
}
