import { v7 as uuidv7 } from "uuid";

import type {
  ActivateProgramQueueItemCommand,
  PlaybackProgress,
  ProgramQueue,
  ProgramQueueMoveRequest,
  TransportAnchor,
} from "@simplewatch/contracts";

import type { AppDatabase } from "../database.js";
import { conflict, notFound } from "../errors.js";
import type { EdgeTaskService } from "./edge-task-service.js";

const COMPLETION_RATIO = 0.9;

// Two automatic slots, even between rooms. Keep *all* retained replicas
// protected, but only count unfinished items with media or an active transfer.
// An evicted unfinished item needs an explicit request; never queue it here.
export const PROGRAM_WINDOW = `
  WITH retained AS (
    SELECT i.id, i.position, i.playback_state,
           i.playback_state = 'current' OR i.media_id IS NOT NULL OR
             COALESCE(t.state IN (
               'queued', 'leased', 'validating', 'uploading', 'received', 'processing'
             ), 0) AS occupies_slot
    FROM program_queue_items i
    LEFT JOIN edge_transfer_jobs t ON t.id = i.transfer_job_id
    WHERE i.queue_id = @queueId AND i.playback_state IN ('current', 'incomplete')
  ), next_items AS (
    SELECT id FROM program_queue_items
    WHERE queue_id = @queueId AND playback_state = 'upcoming'
      AND position > COALESCE((
        SELECT MAX(position) FROM retained WHERE playback_state = 'current'
      ), -1)
    ORDER BY position
    LIMIT MAX(0, 2 - (SELECT COUNT(*) FROM retained WHERE occupies_slot))
  )`;

// Both callers independently verify the transfer against the catalog version.
const USABLE_REPLICA = `
  m.id IS NOT NULL AND m.trashed_at IS NULL
  AND m.state IN ('compatible', 'published')
  AND r.state IN ('ready','protected','eligible')
  AND r.source_sha256 = t.expected_sha256 AND NOT EXISTS (
    SELECT 1 FROM edge_eviction_jobs e WHERE e.cache_replica_id = r.id
      AND e.state IN ('queued','verifying_source','evicting')
  )`;

// Select the latest activation first: an older incomplete history must never
// become resumable again after replay, completion or media replacement.
const ITEM_HISTORY_JOIN = `
  LEFT JOIN media m ON m.id = i.media_id
    AND m.trashed_at IS NULL AND m.state IN ('compatible', 'published')
  LEFT JOIN program_play_history h ON h.id = (
    SELECT id FROM program_play_history
    WHERE queue_id = i.queue_id AND program_item_id = i.id
    ORDER BY activation_sequence DESC LIMIT 1
  )`;

const RESUME_POSITION_MS = `CASE
  WHEN i.playback_state = 'incomplete' AND i.preparation_state = 'ready'
    AND h.completion_kind = 'incomplete' AND h.departed_at IS NOT NULL
    AND h.completed_at IS NULL AND h.duration_ms = m.duration_ms
    AND (h.media_id = m.id OR EXISTS (
      SELECT 1 FROM media old
      JOIN edge_cache_replicas r ON r.media_id = m.id
       AND r.transfer_job_id = i.transfer_job_id AND r.catalog_version_id = i.catalog_version_id
      WHERE old.id = h.media_id AND old.trashed_at IS NOT NULL
        AND old.duration_ms = m.duration_ms AND old.sha256 = m.sha256
        AND length(m.sha256) = 64 AND m.sha256 NOT GLOB '*[^0-9a-f]*'
        AND r.state IN ('ready','protected','eligible')
    ))
    AND h.last_position_ms > 0 AND h.last_position_ms < h.duration_ms
  THEN h.last_position_ms END`;

interface PreparationTarget {
  readonly id: string;
  readonly catalog_version_id: string;
  readonly position: number;
  readonly bytes: number;
  readonly mtime_ms: number;
  readonly sha256: string | null;
  readonly agent_id: string;
  readonly local_id: string;
  readonly catalog_item_id: string;
}

interface QueueRow {
  readonly id: string;
  readonly owner_account_id: string | null;
  readonly display_name: string;
  readonly state: "active" | "completed" | "cleared";
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface ActiveViewing {
  readonly id: string;
  readonly mode: string;
  readonly history_id: string;
  readonly duration_ms: number | null;
  readonly covered_ms: number | null;
}

export class ProgramService {
  public constructor(
    private readonly database: AppDatabase,
    private readonly taskService: EdgeTaskService,
    private readonly now: () => number = Date.now,
  ) {}

  public getOrCreateActiveQueue(
    ownerAccountId: string,
    displayName = "本次放映节目单",
  ): ProgramQueue {
    let queue = this.findActiveQueue();
    if (!queue) {
      const timestamp = this.now();
      const id = uuidv7();
      this.database
        .prepare(
          `INSERT INTO program_queues(
             id, owner_account_id, display_name, state, revision,
             created_at, updated_at, completed_at, cleared_at
           ) VALUES (?, ?, ?, 'active', 0, ?, ?, NULL, NULL)`,
        )
        .run(id, ownerAccountId, displayName, timestamp, timestamp);
      queue = this.requireQueue(id);
    }
    return this.serializeQueue(queue);
  }

  public getActiveQueue(): ProgramQueue | null {
    const queue = this.findActiveQueue();
    return queue ? this.serializeQueue(queue) : null;
  }

  public requestTransferCancellation(edgeTransferId: string): void {
    this.taskService.requestTransferCancellation(edgeTransferId);
  }

  public retryTransfer(edgeTransferId: string): void {
    this.taskService.retryTransfer(edgeTransferId);
  }

  public addItems(
    ownerAccountId: string,
    expectedRevision: number,
    catalogVersionIds: readonly string[],
  ): ProgramQueue {
    const queue = this.findActiveQueue();
    if (!queue) {
      this.getOrCreateActiveQueue(ownerAccountId);
      return this.addItems(ownerAccountId, 0, catalogVersionIds);
    }
    if (queue.revision !== expectedRevision) {
      throw conflict("PROGRAM_REVISION_CONFLICT", "节目单版本已经变化", {
        currentRevision: queue.revision,
      });
    }
    const timestamp = this.now();
    this.database.transaction(() => {
      const position = this.database
        .prepare(
          `SELECT COALESCE(MAX(position), -1) AS position
           FROM program_queue_items WHERE queue_id = ?`,
        )
        .get(queue.id) as { readonly position: number };
      let nextPosition = position.position + 1;
      for (const [index, versionId] of catalogVersionIds.entries()) {
        const version = this.database
          .prepare(
            `SELECT v.id, i.display_name, i.source_state
             FROM edge_catalog_versions v
             JOIN edge_catalog_items i ON i.id = v.catalog_item_id
             WHERE v.id = ? AND i.current_version_id = v.id AND v.source_state = 'present'`,
          )
          .get(versionId) as
          | {
              readonly id: string;
              readonly display_name: string;
              readonly source_state: "present" | "missing";
            }
          | undefined;
        if (!version || version.source_state !== "present") {
          throw conflict(
            "EDGE_SOURCE_UNAVAILABLE",
            `已选第 ${index + 1} 项的家庭源已变化或缺失，请移除该项或刷新片库后重新选择。此次未添加影片。`,
          );
        }
        const duplicate = this.database
          .prepare(
            `SELECT id FROM program_queue_items
             WHERE queue_id = ? AND catalog_version_id = ?
               AND playback_state != 'removed'`,
          )
          .get(queue.id, versionId);
        if (duplicate) continue;
        if (
          this.database
            .prepare(
              `SELECT 1 FROM edge_transfer_jobs WHERE catalog_version_id = ?
               AND state = 'cancel_requested' LIMIT 1`,
            )
            .get(versionId)
        ) {
          throw conflict(
            "EDGE_TRANSFER_CANCELLING",
            "该影片的上次传输正在取消，请稍后重新添加",
          );
        }
        this.database
          .prepare(
            `INSERT INTO program_queue_items(
               id, queue_id, catalog_version_id, transfer_job_id, media_id,
               display_name, position, preparation_state, playback_state,
               pinned, created_at, updated_at, activated_at, finished_at
             ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 'pending', 'upcoming',
                       0, ?, ?, NULL, NULL)`,
          )
          .run(
            uuidv7(),
            queue.id,
            versionId,
            version.display_name,
            nextPosition,
            timestamp,
            timestamp,
          );
        nextPosition += 1;
      }
      // A cached episode is playable even outside the two automatic slots.
      // Repair older unbound upcoming rows on this same mutation, never on GET.
      // Pick the same newest ready job as prepareTransfer; don't fall back to
      // stale replicas when that job is unusable.
      this.database
        .prepare(
          `UPDATE program_queue_items AS i
           SET transfer_job_id = t.id, media_id = m.id,
               preparation_state = 'ready', updated_at = ?
           FROM edge_catalog_versions v
           JOIN edge_catalog_items c ON c.id = v.catalog_item_id AND c.current_version_id = v.id
           JOIN edge_transfer_jobs t ON t.id = (
             SELECT id FROM edge_transfer_jobs
             WHERE catalog_version_id = v.id AND state = 'ready'
             ORDER BY created_at DESC, id DESC LIMIT 1
           )
           JOIN media m ON m.id = t.media_id
           JOIN edge_cache_replicas r ON r.media_id = m.id AND r.transfer_job_id = t.id
             AND r.agent_id = t.agent_id AND r.catalog_version_id = t.catalog_version_id
           WHERE i.queue_id = ? AND i.catalog_version_id = v.id
             AND i.playback_state = 'upcoming' AND i.preparation_state = 'pending'
             AND i.transfer_job_id IS NULL AND i.media_id IS NULL AND i.pinned = 0
             AND c.source_state = 'present' AND v.source_state = 'present'
             AND t.agent_id = c.agent_id AND t.declared_bytes = v.bytes
             AND t.expected_sha256 = v.sha256 AND ${USABLE_REPLICA}`,
        )
        .run(timestamp, queue.id);
      this.renumberItems(queue.id, timestamp);
      this.bumpQueue(queue.id, timestamp);
    })();
    this.reconcilePrefetch(queue.id, ownerAccountId);
    return this.serializeQueue(this.requireQueue(queue.id));
  }

  public reorder(
    queueId: string,
    expectedRevision: number,
    order:
      | readonly string[]
      | Omit<ProgramQueueMoveRequest, "expectedRevision">,
  ): ProgramQueue {
    const owner = this.database
      .transaction(() => {
        const queue = this.requireQueue(queueId);
        if (queue.state !== "active")
          throw conflict("PROGRAM_CLOSED", "节目单已结束");
        if (queue.revision !== expectedRevision) {
          throw conflict("PROGRAM_REVISION_CONFLICT", "节目单版本已经变化", {
            currentRevision: queue.revision,
          });
        }
        const existing = this.database
          .prepare(
            `SELECT id FROM program_queue_items
             WHERE queue_id = ? AND playback_state != 'removed' ORDER BY position`,
          )
          .all(queueId) as Array<{ readonly id: string }>;
        let itemIds: readonly string[];
        if ("itemId" in order) {
          const ids = existing.map(({ id }) => id);
          const from = ids.indexOf(order.itemId);
          if (from < 0) throw notFound("节目单项目不存在");
          const to = from + (order.direction === "up" ? -1 : 1);
          const neighbor = ids[to];
          if (!neighbor)
            throw conflict("PROGRAM_MOVE_BOUNDARY", "该节目已在队首或队尾");
          ids[from] = neighbor;
          ids[to] = order.itemId;
          itemIds = ids;
        } else {
          const requested = new Set(order);
          if (
            existing.length !== order.length ||
            requested.size !== order.length ||
            existing.some(({ id }) => !requested.has(id))
          ) {
            throw conflict("PROGRAM_ITEMS_MISMATCH", "节目单排序项目不完整");
          }
          itemIds = order;
        }
        const timestamp = this.now();
        this.renumberItems(queueId, timestamp, itemIds);
        this.bumpQueue(queueId, timestamp);
        return queue.owner_account_id;
      })
      .immediate();
    if (owner) this.reconcilePrefetch(queueId, owner);
    return this.serializeQueue(this.requireQueue(queueId));
  }

  // Removed rows retain history and still participate in UNIQUE(queue_id, position).
  // Park changed rows above the old maximum before assigning contiguous positions.
  private renumberItems(
    queueId: string,
    timestamp: number,
    activeOrder?: readonly string[],
  ): void {
    const rows = this.database
      .prepare(
        `SELECT id, position FROM program_queue_items WHERE queue_id = ?
         ORDER BY playback_state = 'removed', position`,
      )
      .all(queueId) as Array<{ id: string; position: number }>;
    const changed = rows
      .map((row, index) => ({
        ...row,
        index,
        targetId: activeOrder?.[index] ?? row.id,
      }))
      .filter((row) => row.position !== row.index || row.id !== row.targetId);
    if (!changed.length) return;
    const max = rows.reduce((value, row) => Math.max(value, row.position), -1);
    const update = this.database.prepare(
      "UPDATE program_queue_items SET position = ?, updated_at = ? WHERE id = ? AND queue_id = ?",
    );
    changed.forEach(({ id }, i) =>
      update.run(max + 1 + i, timestamp, id, queueId),
    );
    for (const { targetId, index } of changed)
      update.run(index, timestamp, targetId, queueId);
  }

  public removeItem(
    queueId: string,
    itemId: string,
    expectedRevision: number,
  ): ProgramQueue {
    const queue = this.requireQueue(queueId);
    if (queue.revision !== expectedRevision) {
      throw conflict("PROGRAM_REVISION_CONFLICT", "节目单版本已经变化", {
        currentRevision: queue.revision,
      });
    }
    const item = this.database
      .prepare(
        `SELECT transfer_job_id, playback_state FROM program_queue_items
         WHERE id = ? AND queue_id = ? AND playback_state != 'removed'`,
      )
      .get(itemId, queueId) as
      | {
          readonly transfer_job_id: string | null;
          readonly playback_state: string;
        }
      | undefined;
    if (!item) throw notFound("节目单项目不存在");
    if (item.playback_state === "current") {
      throw conflict("PROGRAM_CURRENT_ITEM", "正在放映的项目不能移除");
    }
    const timestamp = this.now();
    this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE program_queue_items SET playback_state = 'removed',
                  finished_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, timestamp, itemId);
      this.renumberItems(queueId, timestamp);
      this.bumpQueue(queueId, timestamp);
    })();
    if (item.transfer_job_id) {
      const other = this.database
        .prepare(
          `SELECT 1 FROM program_queue_items
           WHERE transfer_job_id = ? AND playback_state != 'removed' LIMIT 1`,
        )
        .get(item.transfer_job_id);
      if (!other) {
        try {
          this.taskService.requestTransferCancellation(item.transfer_job_id);
        } catch {
          // 已进入检片或已终态时不回滚节目单移除。
        }
      }
    }
    if (queue.state === "active" && queue.owner_account_id)
      this.reconcilePrefetch(queueId, queue.owner_account_id);
    else this.recomputeCacheProtection(queueId);
    return this.serializeQueue(this.requireQueue(queueId));
  }

  public setItemPinned(
    queueId: string,
    itemId: string,
    expectedRevision: number,
    pinned: boolean,
  ): ProgramQueue {
    const queue = this.requireQueue(queueId);
    if (queue.revision !== expectedRevision) {
      throw conflict("PROGRAM_REVISION_CONFLICT", "节目单版本已经变化", {
        currentRevision: queue.revision,
      });
    }
    const timestamp = this.now();
    this.database.transaction(() => {
      const changed = this.database
        .prepare(
          `UPDATE program_queue_items SET pinned = ?, updated_at = ?
           WHERE id = ? AND queue_id = ? AND playback_state != 'removed'`,
        )
        .run(pinned ? 1 : 0, timestamp, itemId, queueId);
      if (changed.changes !== 1) throw notFound("节目单项目不存在");
      // Replica pins belong to the cache page, including legacy pins whose
      // origin cannot be recovered. Only an explicit cache action clears one.
      this.bumpQueue(queueId, timestamp);
      this.recomputeCacheProtection(queueId);
    })();
    return this.serializeQueue(this.requireQueue(queueId));
  }

  public departForLibraryWithinTransaction(
    roomId: string,
    queueId: string,
    itemId: string,
    mediaId: string,
    intent:
      | "prompt"
      | NonNullable<ActivateProgramQueueItemCommand["departureDecision"]>,
  ): boolean {
    // Match only the binding being replaced in this room revision. Never
    // apply a manual completion to a detached, resumed or older activation.
    const current = this.database
      .prepare(
        `SELECT i.id, h.id AS history_id, h.duration_ms, h.covered_ms, s.mode
       FROM room_state s JOIN program_queue_items i ON i.id = s.current_program_item_id
         AND i.queue_id = s.program_queue_id AND i.media_id = s.media_id
       JOIN program_play_history h ON h.room_id = s.room_id AND h.queue_id = i.queue_id
         AND h.program_item_id = i.id AND h.media_id = i.media_id
       WHERE s.room_id = ? AND s.mode = 'vod' AND i.playback_state = 'current'
         AND i.queue_id = ? AND i.id = ? AND i.media_id = ?
         AND h.departed_at IS NULL AND h.completion_kind IS NULL
       ORDER BY h.activation_sequence DESC LIMIT 1`,
      )
      .get(roomId, queueId, itemId, mediaId) as ActiveViewing | undefined;
    if (!current)
      throw conflict(
        "PROGRAM_RESUME_CONFLICT",
        "当前节目状态已变化，请刷新节目单。",
      );
    const timestamp = this.now();
    const finished = this.finishViewing(
      current,
      timestamp,
      intent === "prompt" ? undefined : intent,
      false,
    );
    this.bumpQueue(queueId, timestamp);
    this.recomputeCacheProtection(queueId);
    return finished;
  }

  private finishViewing(
    current: ActiveViewing,
    timestamp: number,
    decision: ActivateProgramQueueItemCommand["departureDecision"],
    replaying: boolean,
  ) {
    const coveredRatio =
      current.duration_ms && current.duration_ms > 0
        ? Math.min(1, (current.covered_ms ?? 0) / current.duration_ms)
        : 0;
    if (
      current.mode === "vod" &&
      !replaying &&
      coveredRatio < COMPLETION_RATIO &&
      !decision
    ) {
      throw conflict(
        "PROGRAM_DEPARTURE_DECISION_REQUIRED",
        "当前影片观看不足 90%，请选择确认看完或继续保留未完成状态",
        { coveredRatio },
      );
    }
    const completionKind =
      coveredRatio >= COMPLETION_RATIO
        ? "automatic"
        : decision === "confirm-complete"
          ? "manual"
          : "incomplete";
    this.database
      .prepare(
        `UPDATE program_queue_items
           SET playback_state = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        completionKind === "incomplete" ? "incomplete" : "completed",
        timestamp,
        timestamp,
        current.id,
      );
    if (current.history_id) {
      this.database
        .prepare(
          `UPDATE program_play_history
             SET last_playing = 0, completion_kind = ?, departed_at = ?, completed_at = ?
             WHERE id = ?`,
        )
        .run(
          completionKind,
          timestamp,
          completionKind === "incomplete" ? null : timestamp,
          current.history_id,
        );
    }
    return completionKind !== "incomplete";
  }

  public activateWithinRoomTransaction(
    roomId: string,
    command: ActivateProgramQueueItemCommand,
    effectiveAt: number,
    replayAtEnd?: { mediaId: string; rate: number },
  ): {
    readonly mode: "vod";
    readonly mediaId: string;
    readonly transport: TransportAnchor;
    readonly programQueueId: string;
    readonly programItemId: string;
  } {
    const timestamp = this.now();
    // Settle legacy bindings before inspecting the checkpoint, not after:
    // cleanup can turn an orphaned "current" item into a resumable one.
    this.reconcileRoomBindings(true);
    const item = this.database
      .prepare(
        `SELECT i.id, i.queue_id, m.id AS media_id, i.display_name,
                i.preparation_state, m.duration_ms, i.playback_state,
                h.media_id AS history_media_id,
                h.id AS history_id, h.covered_ms, ${RESUME_POSITION_MS} AS resume_ms
         FROM program_queue_items i
         ${ITEM_HISTORY_JOIN}
         JOIN program_queues q ON q.id = i.queue_id AND q.state = 'active'
         WHERE i.id = ? AND i.queue_id = ? AND i.playback_state != 'removed'`,
      )
      .get(command.programItemId, command.programQueueId) as
      | {
          readonly id: string;
          readonly queue_id: string;
          readonly media_id: string | null;
          readonly display_name: string;
          readonly preparation_state: string;
          readonly playback_state: string;
          readonly history_media_id: string | null;
          readonly duration_ms: number | null;
          readonly history_id: string | null;
          readonly covered_ms: number | null;
          readonly resume_ms: number | null;
        }
      | undefined;
    const resumeId = command.resumeHistoryId;
    const restartId = command.restartHistoryId;
    const selectedId = resumeId ?? restartId;
    if (
      (resumeId !== undefined && restartId !== undefined) ||
      (selectedId !== undefined && item?.history_id !== selectedId) ||
      (resumeId !== undefined && item?.resume_ms == null) ||
      (restartId !== undefined && item?.playback_state !== "incomplete") ||
      (selectedId === undefined &&
        (item?.resume_ms != null ||
          (item?.playback_state === "incomplete" &&
            item.history_id &&
            item.media_id &&
            item.history_media_id !== item.media_id)))
    ) {
      throw conflict(
        "PROGRAM_RESUME_CONFLICT",
        "续播记录已变化或不可用，请刷新节目单后重试",
      );
    }
    if (!item) throw notFound("节目单项目不存在");
    if (item.preparation_state !== "ready" || !item.media_id) {
      throw conflict("PROGRAM_ITEM_NOT_READY", "该影片尚未准备完成");
    }
    const current = this.database
      .prepare(
        `SELECT i.id, h.id AS history_id, h.duration_ms, s.mode,
                h.covered_ms
         FROM program_queue_items i
         JOIN program_play_history h
           ON h.program_item_id = i.id AND h.queue_id = i.queue_id
           AND h.departed_at IS NULL AND h.completion_kind IS NULL
         JOIN room_state s ON s.room_id = h.room_id AND s.room_id = ?
         WHERE i.queue_id = ? AND i.playback_state = 'current' LIMIT 1`,
      )
      .get(roomId, item.queue_id) as ActiveViewing | undefined;
    if (
      replayAtEnd &&
      (current?.id !== item.id ||
        current.mode !== "vod" ||
        item.media_id !== replayAtEnd.mediaId)
    ) {
      throw conflict("PROGRAM_RESUME_CONFLICT", "节目单已更新，请重新选择影片");
    }
    if (current?.id === item.id && current.mode === "vod" && !replayAtEnd) {
      throw conflict("PROGRAM_ITEM_ALREADY_CURRENT", "该影片已经是当前节目");
    }
    if (current)
      this.finishViewing(
        current,
        timestamp,
        command.departureDecision,
        !!replayAtEnd,
      );
    this.database
      .prepare(
        `UPDATE program_queue_items
         SET playback_state = 'current', finished_at = NULL, activated_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(timestamp, timestamp, item.id);
    const sequence = this.database
      .prepare(
        `SELECT COALESCE(MAX(activation_sequence), 0) + 1 AS sequence
         FROM program_play_history WHERE queue_id = ?`,
      )
      .get(item.queue_id) as { readonly sequence: number };
    // Keep the checkpoint even if this room closes before the first sample.
    // Never bridge two activations with a previous sample clock or sequence.
    const historyId = uuidv7();
    const positionMs = resumeId ? item.resume_ms : null;
    this.database
      .prepare(
        `INSERT INTO program_play_history(
           id, queue_id, program_item_id, room_id, media_id, display_name,
           activation_sequence, duration_ms, covered_ms,
           last_progress_sequence, last_position_ms, last_sampled_at_ms,
           last_playing, last_rate, completion_kind, activated_at,
           departed_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, -1, ?, NULL, NULL, NULL,
                   NULL, ?, NULL, NULL)`,
      )
      .run(
        historyId,
        item.queue_id,
        item.id,
        roomId,
        item.media_id,
        item.display_name,
        sequence.sequence,
        item.duration_ms,
        resumeId ? item.covered_ms : 0,
        positionMs,
        timestamp,
      );
    if (resumeId) {
      this.database
        .prepare(
          `INSERT INTO program_watch_ranges(
             play_history_id, range_start_ms, range_end_ms, created_at, updated_at
           )
           SELECT ?, range_start_ms, range_end_ms, ?, ?
           FROM program_watch_ranges WHERE play_history_id = ?`,
        )
        .run(historyId, timestamp, timestamp, resumeId);
    }
    this.bumpQueue(item.queue_id, timestamp);
    this.recomputeCacheProtection(item.queue_id);
    return {
      mode: "vod",
      mediaId: item.media_id,
      transport: {
        state: command.playNow === true ? "playing" : "paused",
        positionSec: (positionMs ?? 0) / 1000,
        rate: replayAtEnd?.rate ?? 1,
        anchoredAtServerMs: effectiveAt,
      },
      programQueueId: item.queue_id,
      programItemId: item.id,
    };
  }

  public recordProgress(roomId: string, progress: PlaybackProgress): void {
    const state = this.database
      .prepare(
        `SELECT revision, media_id, program_queue_id, current_program_item_id
         FROM room_state WHERE room_id = ?`,
      )
      .get(roomId) as
      | {
          readonly revision: number;
          readonly media_id: string | null;
          readonly program_queue_id: string | null;
          readonly current_program_item_id: string | null;
        }
      | undefined;
    if (
      !state ||
      state.revision !== progress.roomRevision ||
      state.media_id !== progress.mediaId ||
      state.program_queue_id !== progress.programQueueId ||
      state.current_program_item_id !== progress.programItemId
    ) {
      throw conflict("PLAYBACK_PROGRESS_STALE", "播放进度与当前节目不一致");
    }
    const history = this.database
      .prepare(
        `SELECT id, duration_ms, last_progress_sequence, last_position_ms,
                last_sampled_at_ms, last_playing, last_rate
         FROM program_play_history
         WHERE room_id = ? AND program_item_id = ? AND departed_at IS NULL
         ORDER BY activation_sequence DESC LIMIT 1`,
      )
      .get(roomId, progress.programItemId) as
      | {
          readonly id: string;
          readonly duration_ms: number | null;
          readonly last_progress_sequence: number;
          readonly last_position_ms: number | null;
          readonly last_sampled_at_ms: number | null;
          readonly last_playing: number | null;
          readonly last_rate: number | null;
        }
      | undefined;
    if (!history) throw notFound("当前节目缺少播放历史");
    if (progress.sequence <= history.last_progress_sequence) return;
    const positionMs = Math.max(
      0,
      Math.min(
        Math.round(progress.positionSec * 1000),
        history.duration_ms ?? Number.MAX_SAFE_INTEGER,
      ),
    );
    this.database.transaction(() => {
      if (
        history.last_playing === 1 &&
        history.last_position_ms !== null &&
        history.last_sampled_at_ms !== null
      ) {
        const elapsed = Math.max(
          0,
          progress.sampledAtClientMs - history.last_sampled_at_ms,
        );
        const delta = positionMs - history.last_position_ms;
        const maximumPlausible =
          elapsed * Math.max(history.last_rate ?? 1, progress.rate) + 2000;
        if (delta > 0 && delta <= maximumPlausible) {
          this.mergeWatchRange(
            history.id,
            history.last_position_ms,
            positionMs,
          );
        }
      }
      const covered = this.database
        .prepare(
          `SELECT COALESCE(SUM(range_end_ms - range_start_ms), 0) AS covered
           FROM program_watch_ranges WHERE play_history_id = ?`,
        )
        .get(history.id) as { readonly covered: number };
      this.database
        .prepare(
          `UPDATE program_play_history
           SET covered_ms = ?, last_progress_sequence = ?, last_position_ms = ?,
               last_sampled_at_ms = ?, last_playing = ?, last_rate = ?
           WHERE id = ?`,
        )
        .run(
          covered.covered,
          progress.sequence,
          positionMs,
          progress.sampledAtClientMs,
          progress.playing ? 1 : 0,
          progress.rate,
          history.id,
        );
    })();
  }

  public prepareItem(
    queueId: string,
    itemId: string,
    expectedRevision: number,
    ownerAccountId: string,
  ): ProgramQueue {
    return this.database
      .transaction(() => {
        const queue = this.requireQueue(queueId);
        if (queue.state !== "active")
          throw conflict("PROGRAM_CLOSED", "节目单已结束");
        if (queue.owner_account_id !== ownerAccountId)
          throw notFound("节目单不存在");
        if (queue.revision !== expectedRevision)
          throw conflict("PROGRAM_REVISION_CONFLICT", "节目单版本已经变化", {
            currentRevision: queue.revision,
          });
        const item = this.database
          .prepare(
            `SELECT preparation_state, playback_state, media_id, transfer_job_id FROM program_queue_items
         WHERE queue_id = ? AND id = ? AND playback_state != 'removed'`,
          )
          .get(queueId, itemId) as
          | {
              preparation_state: string;
              playback_state: string;
              media_id: string | null;
              transfer_job_id: string | null;
            }
          | undefined;
        if (!item) throw notFound("节目单项目不存在");
        const firstRequest =
          item.playback_state === "upcoming" &&
          item.preparation_state === "pending" &&
          item.transfer_job_id === null;
        if (
          (!firstRequest && item.preparation_state !== "evicted") ||
          item.playback_state === "current" ||
          item.media_id !== null
        )
          throw conflict(
            "PROGRAM_ITEM_NOT_EVICTED",
            "只能准备尚未传输的待放映影片或重新准备已回收的影片",
          );
        const timestamp = this.now();
        // Fresh scans have no digest until the first upload authorization.
        // Never extend this exception to a checkpoint or a real eviction.
        const target = this.database
          .prepare(
            `SELECT i.id, i.catalog_version_id, i.position, v.bytes, v.mtime_ms,
                v.sha256, c.agent_id, c.local_id, v.catalog_item_id
         FROM program_queue_items i
         JOIN edge_catalog_versions v ON v.id = i.catalog_version_id
         JOIN edge_catalog_items c ON c.id = v.catalog_item_id AND c.current_version_id = v.id
         LEFT JOIN edge_transfer_jobs old ON old.id = i.transfer_job_id
         WHERE i.id = ? AND c.source_state = 'present' AND v.source_state = 'present'
           AND (i.transfer_job_id IS NULL OR (
             old.catalog_version_id = v.id AND old.agent_id = c.agent_id
             AND old.declared_bytes = v.bytes AND old.expected_sha256 IS v.sha256
           ))
           AND (v.sha256 IS NOT NULL OR (
             i.playback_state = 'upcoming'
             AND NOT EXISTS (SELECT 1 FROM program_play_history WHERE program_item_id = i.id)
             AND (i.preparation_state = 'pending' OR (
               old.state = 'cancelled' AND old.media_id IS NULL AND old.upload_id IS NULL
               AND old.owner_account_id = ? AND EXISTS (
                 SELECT 1 FROM audit_events a WHERE a.actor_kind = 'host' AND a.actor_id = old.owner_account_id
                   AND a.action = 'program.item.prepare' AND a.target_id = i.id || ':' || old.id
                   AND a.outcome IN ('queued','validating')
               ) AND EXISTS (
                 SELECT 1 FROM edge_agent_tasks a
                 WHERE a.agent_id = c.agent_id AND a.kind = 'upload' AND a.state = 'cancelled'
                   AND json_extract(a.payload_json, '$.edgeTransferId') = old.id
                   AND json_extract(a.payload_json, '$.catalogVersionId') = v.id
                   AND json_extract(a.payload_json, '$.expectedMtimeMs') = v.mtime_ms
                   AND json_extract(a.payload_json, '$.expectedBytes') = v.bytes
               )
             ))
           ))`,
          )
          .get(itemId, ownerAccountId) as PreparationTarget | undefined;
        if (!target)
          throw conflict(
            "EDGE_SOURCE_UNAVAILABLE",
            "家庭原片已变化或无法核实，请刷新片库",
          );
        const agent = this.database
          .prepare(
            `SELECT 1 FROM edge_agents a JOIN edge_agent_tokens t ON t.agent_id = a.id
         WHERE a.id = ? AND a.enabled = 1 AND a.revoked_at IS NULL
           AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?) LIMIT 1`,
          )
          .get(target.agent_id, timestamp);
        if (!agent)
          throw conflict("EDGE_AGENT_UNAVAILABLE", "家庭端已停用或凭据已失效");
        if (
          !this.prepareTransfer(target, ownerAccountId, timestamp, {
            previousTransferId: item.transfer_job_id,
            firstRequest,
          })
        )
          throw conflict(
            "EDGE_TRANSFER_UNAVAILABLE",
            "原缓存或传输状态已变化，请刷新后重试",
          );
        // Record the exact item/transfer pair, including reuse of existing
        // work. A cancellation must not reopen an unrelated automatic upload.
        this.database
          .prepare(
            `INSERT INTO audit_events(
               id, actor_kind, actor_id, action, target_id, outcome, created_at
             )
             SELECT ?, 'host', ?, 'program.item.prepare',
                    id || ':' || transfer_job_id, preparation_state, ?
             FROM program_queue_items WHERE id = ?`,
          )
          .run(uuidv7(), ownerAccountId, timestamp, itemId);
        // The host explicitly requested retention. Completed and out-of-window
        // upcoming replicas would otherwise be eligible as soon as they arrive.
        if (item.playback_state !== "incomplete") {
          this.database
            .prepare("UPDATE program_queue_items SET pinned = 1 WHERE id = ?")
            .run(itemId);
        }
        this.bumpQueue(queueId, timestamp);
        this.recomputeCacheProtection(queueId);
        return this.serializeQueue(this.requireQueue(queueId));
      })
      .immediate();
  }

  public reconcilePrefetch(queueId: string, ownerAccountId: string): void {
    const targets = this.database
      .prepare(
        `${PROGRAM_WINDOW}
         SELECT i.id, i.catalog_version_id, i.position, v.bytes, v.mtime_ms,
                v.sha256, c.agent_id, c.local_id, v.catalog_item_id
         FROM next_items desired
         JOIN program_queue_items i ON i.id = desired.id
         JOIN edge_catalog_versions v ON v.id = i.catalog_version_id
         JOIN edge_catalog_items c ON c.id = v.catalog_item_id
         WHERE i.preparation_state IN ('pending', 'evicted')
           AND c.source_state = 'present' AND v.source_state = 'present'
           AND c.current_version_id = v.id
           AND NOT EXISTS (
             SELECT 1 FROM edge_transfer_jobs t
             WHERE t.id = i.transfer_job_id AND t.state = 'cancelled'
           )
         ORDER BY i.position`,
      )
      .all({ queueId }) as PreparationTarget[];
    const timestamp = this.now();
    for (const target of targets) {
      this.database.transaction(() =>
        this.prepareTransfer(target, ownerAccountId, timestamp),
      )();
    }
    this.recomputeCacheProtection(queueId);
  }

  // Removing a queued episode cancels the old transfer. A re-added row
  // has a new ID; only an explicit first request may cross that boundary.
  private cancelledPreparationForReaddedItem(
    target: PreparationTarget,
    ownerAccountId: string,
  ): string | null {
    const previous = this.database
      .prepare(
        `SELECT t.id, EXISTS (
           SELECT 1 FROM program_queue_items old
           JOIN program_queue_items fresh ON fresh.queue_id = old.queue_id
           JOIN audit_events event ON event.target_id = old.id || ':' || t.id
             AND event.actor_kind = 'host' AND event.actor_id = @owner
             AND event.action = 'program.item.prepare'
           JOIN edge_agent_tasks task ON task.agent_id = @agent AND task.kind = 'upload'
             AND task.state = 'cancelled' AND task.lease_until IS NULL
             AND json_extract(task.payload_json, '$.edgeTransferId') = t.id
             AND json_extract(task.payload_json, '$.catalogVersionId') = @version
             AND json_extract(task.payload_json, '$.catalogItemId') = @catalogItem
             AND json_extract(task.payload_json, '$.localId') = @local
             AND json_extract(task.payload_json, '$.expectedBytes') = @bytes
             AND json_extract(task.payload_json, '$.expectedMtimeMs') = @mtime
             AND json_extract(task.payload_json, '$.expectedSha256') IS @sha
           WHERE fresh.id = @item AND old.playback_state = 'removed'
             AND old.catalog_version_id = @version AND old.transfer_job_id = t.id
             AND old.finished_at <= fresh.created_at AND old.media_id IS NULL
             AND t.agent_id = @agent AND t.owner_account_id = @owner
             AND t.declared_bytes = @bytes AND t.expected_sha256 IS @sha
             AND t.media_id IS NULL AND t.error_code = 'CANCELLED_BY_HOST'
             AND t.finished_at IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM program_queue_items WHERE transfer_job_id = t.id AND playback_state != 'removed'
             ) AND NOT EXISTS (
               SELECT 1 FROM edge_upload_credentials WHERE edge_job_id = t.id AND revoked_at IS NULL
             ) AND (t.upload_id IS NULL OR EXISTS (
               SELECT 1 FROM uploads WHERE id = t.upload_id AND edge_job_id = t.id
                 AND state = 'cancelled' AND reserved_bytes = 0
             ))
         ) AS verified
         FROM edge_transfer_jobs t WHERE t.state = 'cancelled' AND t.id = (
           SELECT id FROM edge_transfer_jobs WHERE catalog_version_id = @version
           ORDER BY created_at DESC, id DESC LIMIT 1
         )`,
      )
      .get({
        item: target.id,
        owner: ownerAccountId,
        agent: target.agent_id,
        version: target.catalog_version_id,
        catalogItem: target.catalog_item_id,
        local: target.local_id,
        bytes: target.bytes,
        mtime: target.mtime_ms,
        sha: target.sha256,
      }) as { id: string; verified: number } | undefined;
    if (previous && !previous.verified)
      throw conflict(
        "EDGE_TRANSFER_UNAVAILABLE",
        "无法核实上次取消的传输是否来自已移除的同一原片或是否已清理，请检查传输记录",
      );
    return previous?.id ?? null;
  }

  private prepareTransfer(
    target: PreparationTarget,
    ownerAccountId: string,
    timestamp: number,
    manual?: { previousTransferId: string | null; firstRequest: boolean },
  ): boolean {
    const existing = this.database
      .prepare(
        `SELECT t.id, t.state, t.media_id,
              t.agent_id = @agent AND t.declared_bytes = @bytes
                AND t.expected_sha256 IS @sha AS same_source,
              ${USABLE_REPLICA} AS usable
       FROM edge_transfer_jobs t
       LEFT JOIN media m ON m.id = t.media_id
       LEFT JOIN edge_cache_replicas r ON r.media_id = m.id AND r.transfer_job_id = t.id
         AND r.agent_id = t.agent_id AND r.catalog_version_id = t.catalog_version_id
       WHERE t.catalog_version_id = @version AND t.state IN (
         'ready','queued','leased','validating','uploading','received','processing','blocked_storage','cancel_requested'
       )
       ORDER BY CASE t.state WHEN 'ready' THEN 0 WHEN 'blocked_storage' THEN 2
         WHEN 'cancel_requested' THEN 3 ELSE 1 END, t.created_at DESC, t.id DESC LIMIT 1`,
      )
      .get({
        version: target.catalog_version_id,
        agent: target.agent_id,
        bytes: target.bytes,
        sha: target.sha256,
      }) as
      | {
          id: string;
          state: string;
          media_id: string | null;
          same_source: number;
          usable: number | null;
        }
      | undefined;
    if (existing) {
      if (
        existing.same_source !== 1 ||
        existing.state === "cancel_requested" ||
        (existing.state === "ready" && existing.usable !== 1)
      )
        return false;
      // A dangling transfer row is not evidence that an agent will do work.
      // Once received, the cloud worker can finish without a live agent task.
      if (
        manual &&
        ["queued", "leased", "validating", "uploading"].includes(
          existing.state,
        ) &&
        !this.database
          .prepare(
            `SELECT 1 FROM edge_agent_tasks
             WHERE agent_id = ? AND kind = 'upload' AND state IN ('queued','leased')
               AND json_extract(payload_json, '$.edgeTransferId') = ?
               AND json_extract(payload_json, '$.catalogVersionId') = ?
               AND json_extract(payload_json, '$.expectedMtimeMs') = ?
               AND json_extract(payload_json, '$.expectedBytes') = ? LIMIT 1`,
          )
          .get(
            target.agent_id,
            existing.id,
            target.catalog_version_id,
            target.mtime_ms,
            target.bytes,
          )
      )
        return false;
      const preparation =
        existing.state === "ready"
          ? "ready"
          : existing.state === "blocked_storage"
            ? "blocked"
            : toPreparationState(existing.state);
      this.database
        .prepare(
          `UPDATE program_queue_items SET transfer_job_id = ?, media_id = ?,
             preparation_state = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          existing.id,
          preparation === "ready" ? existing.media_id : null,
          preparation,
          timestamp,
          target.id,
        );
      return true;
    }
    // A terminal transfer can still have a leased task or an upload awaiting
    // cleanup. Never create another writer or bypass retry for a failed job.
    if (
      manual &&
      this.database
        .prepare(
          `SELECT 1 FROM edge_agent_tasks a
           LEFT JOIN edge_transfer_jobs t ON t.id = json_extract(a.payload_json, '$.edgeTransferId')
           WHERE a.kind = 'upload' AND a.state IN ('queued','leased')
             AND (t.catalog_version_id = @version OR json_extract(a.payload_json, '$.catalogVersionId') = @version)
           UNION ALL
           SELECT 1 FROM edge_transfer_jobs t JOIN uploads u
             ON u.edge_job_id = t.id OR u.id = t.upload_id
           WHERE t.catalog_version_id = @version
             AND (u.reserved_bytes > 0 OR u.state IN ('authorized','uploading','received'))
           UNION ALL
           SELECT 1 FROM edge_transfer_jobs t
           WHERE t.catalog_version_id = @version AND t.id = (
             SELECT id FROM edge_transfer_jobs WHERE catalog_version_id = @version
             ORDER BY created_at DESC, id DESC LIMIT 1
           ) AND NOT (
             (t.state = 'evicted' AND t.expected_sha256 IS @sha AND @sha IS NOT NULL
               AND t.agent_id IS @agent AND t.declared_bytes = @bytes)
             OR (t.state = 'cancelled' AND t.id IS @previous)
           )
           LIMIT 1`,
        )
        .get({
          version: target.catalog_version_id,
          previous: manual.firstRequest
            ? this.cancelledPreparationForReaddedItem(target, ownerAccountId)
            : manual.previousTransferId,
          sha: target.sha256,
          agent: target.agent_id,
          bytes: target.bytes,
        })
    )
      return false;
    const transferId = uuidv7();
    this.database
      .prepare(
        `INSERT INTO edge_transfer_jobs(
               id, agent_id, catalog_version_id, owner_account_id, state,
               priority, declared_bytes, transferred_bytes, expected_sha256,
               upload_id, media_id, attempts, max_attempts, error_code,
               error_message, last_progress_at, created_at, updated_at,
               ready_at, finished_at
             ) VALUES (?, ?, ?, ?, 'queued', ?, ?, 0, ?, NULL, NULL, 0, 1024,
                       NULL, NULL, NULL, ?, ?, NULL, NULL)`,
      )
      .run(
        transferId,
        target.agent_id,
        target.catalog_version_id,
        ownerAccountId,
        1000 - target.position,
        target.bytes,
        target.sha256,
        timestamp,
        timestamp,
      );
    this.database
      .prepare(
        `UPDATE program_queue_items
             SET transfer_job_id = ?, preparation_state = 'queued', updated_at = ?
             WHERE id = ?`,
      )
      .run(transferId, timestamp, target.id);
    this.taskService.enqueue(
      target.agent_id,
      {
        kind: "upload",
        edgeTransferId: transferId,
        catalogItemId: target.catalog_item_id,
        catalogVersionId: target.catalog_version_id,
        localId: target.local_id,
        expectedBytes: target.bytes,
        expectedMtimeMs: target.mtime_ms,
        expectedSha256: target.sha256,
      },
      `edge-upload:${target.catalog_version_id}:${transferId}`,
      1000 - target.position,
    );
    return true;
  }

  public recomputeCacheProtection(queueId: string): void {
    const timestamp = this.now();
    // A removed row and a re-added item can share a transfer. A replica
    // stays protected if any reference needs it, regardless of row order.
    const replicas = this.database
      .prepare(
        `${PROGRAM_WINDOW}, window_items AS (
           SELECT id FROM retained UNION ALL SELECT id FROM next_items
         )
         SELECT r.id, r.state, r.pinned, r.protected_reason,
                MAX(w.id IS NOT NULL) AS in_window,
                MAX(i.playback_state != 'removed' AND i.pinned = 1) AS item_pinned
         FROM edge_cache_replicas r
         JOIN program_queue_items i ON i.transfer_job_id = r.transfer_job_id
         LEFT JOIN window_items w ON w.id = i.id
         WHERE i.queue_id = @queueId
           AND r.state IN ('ready', 'eligible', 'protected')
         GROUP BY r.id`,
      )
      .all({ queueId }) as Array<{
      readonly id: string;
      readonly state: string;
      readonly pinned: number;
      readonly protected_reason: string | null;
      readonly in_window: number;
      readonly item_pinned: number;
    }>;
    const update = this.database.prepare(
      `UPDATE edge_cache_replicas
       SET state = ?, protected_reason = ?, row_version = row_version + 1,
           updated_at = ? WHERE id = ?`,
    );
    for (const replica of replicas) {
      const nextReason =
        replica.pinned === 1
          ? replica.item_pinned === 1
            ? "manual-and-program-pin"
            : "manual-pin"
          : replica.item_pinned === 1
            ? "program-pin"
            : replica.in_window === 1
              ? "program-window"
              : null;
      const nextState = nextReason ? "protected" : "eligible";
      if (
        replica.state !== nextState ||
        replica.protected_reason !== nextReason
      ) {
        update.run(nextState, nextReason, timestamp, replica.id);
      }
    }
  }

  public recomputeActiveProtection(): void {
    const queue = this.findActiveQueue();
    if (queue) this.recomputeCacheProtection(queue.id);
  }

  // Periodic reconciliation only revisits stale bindings. An explicit room
  // transition can also release old current items that lost their binding.
  public reconcileRoomBindings(includeOrphans = false): number {
    return this.database.transaction(() => {
      const now = this.now();
      const stale = this.database
        .prepare(
          `UPDATE room_state AS s
         SET program_queue_id = NULL, current_program_item_id = NULL, updated_at = ?
         WHERE (program_queue_id IS NOT NULL OR current_program_item_id IS NOT NULL)
           AND NOT EXISTS (
             SELECT 1 FROM rooms r
             JOIN program_play_history h ON h.room_id = r.id
             JOIN program_queue_items i ON i.id = h.program_item_id
             WHERE r.id = s.room_id AND r.status = 'active' AND s.mode = 'vod'
               AND i.playback_state = 'current' AND i.queue_id = s.program_queue_id
               AND i.id = s.current_program_item_id AND i.media_id = s.media_id
               AND h.queue_id = i.queue_id AND h.media_id = i.media_id
               AND h.departed_at IS NULL AND h.completion_kind IS NULL
           )`,
        )
        .run(now).changes;
      if (!stale && !includeOrphans) return 0;

      // A queue outlives a room. Never finish a new activation just because a
      // closed room references the same item. Live suspension has its own receipt.
      const rows = this.database
        .prepare(
          `SELECT i.id, i.queue_id, h.id AS history_id, h.duration_ms, h.covered_ms,
                s.mode AS bound_mode
         FROM program_queue_items i
         LEFT JOIN program_play_history h ON h.program_item_id = i.id
           AND h.queue_id = i.queue_id AND h.departed_at IS NULL
           AND h.completion_kind IS NULL
         LEFT JOIN rooms r ON r.id = h.room_id AND r.status = 'active'
         LEFT JOIN room_state s ON s.room_id = r.id
           AND s.media_id = i.media_id AND h.media_id = i.media_id AND (
             (s.mode = 'vod' AND s.program_queue_id = i.queue_id
                AND s.current_program_item_id = i.id)
             OR (s.mode = 'live' AND json_extract(s.transport_json, '$.resumeHistoryId') = h.id)
           )
         WHERE i.playback_state = 'current'
         ORDER BY s.mode IS NULL, h.activation_sequence DESC`,
        )
        .all() as Array<{
        id: string;
        queue_id: string;
        history_id: string | null;
        duration_ms: number | null;
        covered_ms: number | null;
        bound_mode: string | null;
      }>;
      const handled = new Set<string>();
      const queues = new Set<string>();
      for (const row of rows) {
        if (row.bound_mode && !handled.has(row.id)) {
          handled.add(row.id);
          continue;
        }
        const complete =
          !!row.duration_ms &&
          (row.covered_ms ?? 0) / row.duration_ms >= COMPLETION_RATIO;
        if (row.history_id) {
          this.database
            .prepare(
              `UPDATE program_play_history SET last_playing = 0, completion_kind = ?,
               departed_at = ?, completed_at = ? WHERE id = ? AND departed_at IS NULL`,
            )
            .run(
              complete ? "automatic" : "incomplete",
              now,
              complete ? now : null,
              row.history_id,
            );
        }
        if (handled.has(row.id)) continue;
        handled.add(row.id);
        queues.add(row.queue_id);
        this.database
          .prepare(
            `UPDATE program_queue_items SET playback_state = ?, finished_at = ?, updated_at = ?
           WHERE id = ? AND playback_state = 'current'`,
          )
          .run(complete ? "completed" : "incomplete", now, now, row.id);
      }
      for (const queueId of queues) {
        this.bumpQueue(queueId, now);
        this.recomputeCacheProtection(queueId);
      }
      return stale;
    })();
  }

  private mergeWatchRange(
    historyId: string,
    startMs: number,
    endMs: number,
  ): void {
    const ranges = this.database
      .prepare(
        `SELECT range_start_ms, range_end_ms FROM program_watch_ranges
         WHERE play_history_id = ? ORDER BY range_start_ms`,
      )
      .all(historyId) as Array<{
      readonly range_start_ms: number;
      readonly range_end_ms: number;
    }>;
    const merged: Array<{ start: number; end: number }> = [];
    for (const range of [
      ...ranges.map((row) => ({
        start: row.range_start_ms,
        end: row.range_end_ms,
      })),
      { start: startMs, end: endMs },
    ].sort((left, right) => left.start - right.start)) {
      const last = merged.at(-1);
      if (!last || range.start > last.end) merged.push({ ...range });
      else last.end = Math.max(last.end, range.end);
    }
    this.database
      .prepare("DELETE FROM program_watch_ranges WHERE play_history_id = ?")
      .run(historyId);
    const insert = this.database.prepare(
      `INSERT INTO program_watch_ranges(
         play_history_id, range_start_ms, range_end_ms, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?)`,
    );
    const timestamp = this.now();
    for (const range of merged) {
      insert.run(historyId, range.start, range.end, timestamp, timestamp);
    }
  }

  private serializeQueue(queue: QueueRow): ProgramQueue {
    const items = this.database
      .prepare(
        `SELECT i.id, i.catalog_version_id, i.transfer_job_id, i.media_id,
                i.display_name, i.position, i.preparation_state,
                i.playback_state, i.pinned,
                h.id AS history_id, h.duration_ms, h.covered_ms,
                h.completion_kind, ${RESUME_POSITION_MS} AS resume_ms
         FROM program_queue_items i
         ${ITEM_HISTORY_JOIN}
         WHERE i.queue_id = ? AND i.playback_state != 'removed'
         ORDER BY i.position`,
      )
      .all(queue.id) as Array<Record<string, unknown>>;
    const current = items.find((item) => item.playback_state === "current");
    return {
      id: queue.id,
      displayName: queue.display_name,
      state: queue.state,
      revision: queue.revision,
      currentItemId: typeof current?.id === "string" ? current.id : null,
      items: items.map((item) => {
        const historyId =
          typeof item.history_id === "string" ? item.history_id : null;
        const duration =
          typeof item.duration_ms === "number" ? item.duration_ms : null;
        const covered =
          typeof item.covered_ms === "number" ? item.covered_ms : 0;
        return {
          id: String(item.id),
          queueId: queue.id,
          catalogVersionId:
            typeof item.catalog_version_id === "string"
              ? item.catalog_version_id
              : null,
          transferId:
            typeof item.transfer_job_id === "string"
              ? item.transfer_job_id
              : null,
          mediaId: typeof item.media_id === "string" ? item.media_id : null,
          displayName: String(item.display_name),
          position: Number(item.position),
          preparationState:
            item.preparation_state as ProgramQueue["items"][number]["preparationState"],
          playbackState:
            item.playback_state as ProgramQueue["items"][number]["playbackState"],
          pinned: item.pinned === 1,
          watchCoverage: historyId
            ? {
                historyId,
                resumePositionSec:
                  typeof item.resume_ms === "number"
                    ? item.resume_ms / 1000
                    : null,
                durationMs: duration,
                coveredMs: covered,
                coveredRatio:
                  duration && duration > 0
                    ? Math.min(1, covered / duration)
                    : 0,
                completed:
                  item.completion_kind === "automatic" ||
                  item.completion_kind === "manual",
                completionKind:
                  (item.completion_kind as
                    | "automatic"
                    | "manual"
                    | "incomplete"
                    | null) ?? null,
                ranges: this.database
                  .prepare(
                    `SELECT range_start_ms, range_end_ms
                     FROM program_watch_ranges WHERE play_history_id = ?
                     ORDER BY range_start_ms`,
                  )
                  .all(historyId)
                  .map((range) => ({
                    startMs: (range as { range_start_ms: number })
                      .range_start_ms,
                    endMs: (range as { range_end_ms: number }).range_end_ms,
                  })),
              }
            : null,
        };
      }),
      createdAt: new Date(queue.created_at).toISOString(),
      updatedAt: new Date(queue.updated_at).toISOString(),
    };
  }

  private findActiveQueue(): QueueRow | undefined {
    return this.database
      .prepare("SELECT * FROM program_queues WHERE state = 'active' LIMIT 1")
      .get() as QueueRow | undefined;
  }

  private requireQueue(queueId: string): QueueRow {
    const queue = this.database
      .prepare("SELECT * FROM program_queues WHERE id = ?")
      .get(queueId) as QueueRow | undefined;
    if (!queue) throw notFound("节目单不存在");
    return queue;
  }

  private bumpQueue(queueId: string, timestamp: number): void {
    this.database
      .prepare(
        `UPDATE program_queues SET revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(timestamp, queueId);
  }
}

function toPreparationState(
  state: string,
): "queued" | "validating" | "uploading" | "processing" {
  if (state === "validating") return "validating";
  if (state === "uploading" || state === "received") return "uploading";
  if (state === "processing") return "processing";
  return "queued";
}
