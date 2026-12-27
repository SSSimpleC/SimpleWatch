import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { v7 as uuidv7 } from "uuid";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildApp, type BuiltApp } from "../src/app.js";
import { EdgeEvictionService } from "../src/services/edge-eviction-service.js";

const origin = "https://watch.example.test";
const fixedNow = 1_750_000_000_000;
let built: BuiltApp;
let root: string;

beforeEach(async () => {
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/program-prefetch-test-"));
  built = await buildApp({
    databasePath: join(root, "simplewatch.sqlite3"),
    migrationsPath: resolve("migrations"),
    publicOrigin: origin,
    mediaRoot: join(root, "media"),
    uploadRoot: join(root, "uploads"),
    inboxRoot: join(root, "inbox"),
    subtitleRoot: join(root, "subtitles"),
    trashRoot: join(root, "trash"),
    now: () => fixedNow,
    authFailureDelay: () => Promise.resolve(),
  });
  await built.authService.bootstrapAdmin(
    "Host",
    "host-test-password-24-characters",
  );
});

afterEach(async () => {
  await built.app.close();
  rmSync(root, { recursive: true, force: true });
});

describe("Program two-slot prefetch and cache protection", () => {
  it("prefetches exactly the first two items and repeated reconciliation does not spill into later episodes", () => {
    const fixture = seedProgram(4);

    expect(itemPreparation(fixture.queueId)).toEqual([
      "queued",
      "queued",
      "pending",
      "pending",
    ]);
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(count("edge_agent_tasks")).toBe(2);

    built.programService.reconcilePrefetch(fixture.queueId, fixture.ownerId);
    expect(itemPreparation(fixture.queueId)).toEqual([
      "queued",
      "queued",
      "pending",
      "pending",
    ]);
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(count("edge_agent_tasks")).toBe(2);
  });

  it("uses current plus next, then current plus retained-incomplete, without a third automatic slot", async () => {
    const login = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(login.sessionToken);
    const room = built.roomService.createAccountRoom(account);
    const identity = built.roomService.authenticate(
      login.sessionToken,
      room.roomId,
    );
    const fixture = seedProgram(4, account.account_id);
    const first = promoteReady(fixture.itemIds[0]!);
    const second = promoteReady(fixture.itemIds[1]!);
    built.programService.recomputeActiveProtection();

    expect(automaticProtectedItemIds()).toEqual(
      new Set([fixture.itemIds[0], fixture.itemIds[1]]),
    );
    let snapshot = built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: 0,
      effectiveAtServerMs: fixedNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: fixture.queueId,
        programItemId: fixture.itemIds[0]!,
      },
    });
    expect(snapshot.media?.id).toBe(first.mediaId);
    expect(itemPreparation(fixture.queueId)).toEqual([
      "ready",
      "ready",
      "pending",
      "pending",
    ]);
    expect(automaticProtectedItemIds()).toEqual(
      new Set([fixture.itemIds[0], fixture.itemIds[1]]),
    );

    snapshot = built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: snapshot.revision,
      effectiveAtServerMs: fixedNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: fixture.queueId,
        programItemId: fixture.itemIds[1]!,
        departureDecision: "continue-incomplete",
      },
    });
    expect(snapshot.media?.id).toBe(second.mediaId);
    expect(itemPlayback(fixture.queueId)).toEqual([
      "incomplete",
      "current",
      "upcoming",
      "upcoming",
    ]);
    expect(itemPreparation(fixture.queueId)).toEqual([
      "ready",
      "ready",
      "pending",
      "pending",
    ]);
    expect(automaticProtectedItemIds()).toEqual(
      new Set([fixture.itemIds[0], fixture.itemIds[1]]),
    );
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(count("edge_agent_tasks")).toBe(2);

    // No sample arrived for the second activation. Closing must not expose
    // either retained replica, or silently prefetch episodes three and four.
    built.roomService.closeByHost(identity);
    expect(itemPlayback(fixture.queueId)).toEqual([
      "incomplete",
      "incomplete",
      "upcoming",
      "upcoming",
    ]);
    expect(automaticProtectedItemIds()).toEqual(
      new Set(fixture.itemIds.slice(0, 2)),
    );
    built.programService.reconcilePrefetch(fixture.queueId, fixture.ownerId);
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(count("edge_agent_tasks")).toBe(2);
    createBlockedTransferForItem(
      fixture.itemIds[2]!,
      fixture.agentId,
      fixture.ownerId,
    );
    new EdgeEvictionService(
      built.database,
      built.edgeTaskService,
      join(root, "media"),
      join(root, "trash"),
      () => fixedNow,
      () => 0,
    ).reconcile();
    expect(
      built.database.prepare("SELECT id FROM edge_eviction_jobs").all(),
    ).toEqual([]);
  });

  it("fills the freed slot only once when a second episode is marked watched before switching to the library", async () => {
    const login = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(login.sessionToken);
    const room = built.roomService.createAccountRoom(account);
    const identity = built.roomService.authenticate(
      login.sessionToken,
      room.roomId,
    );
    const { queueId, itemIds } = seedProgram(4, account.account_id);
    for (const [i, id] of itemIds.slice(0, 2).entries()) {
      promoteReady(id);
      built.roomService.applyCommand(identity, {
        commandId: uuidv7(),
        expectedRevision: i,
        effectiveAtServerMs: fixedNow + 750,
        command: {
          kind: "activate-queue-item",
          programQueueId: queueId,
          programItemId: id,
          departureDecision: "continue-incomplete",
        },
      });
    }
    const mediaId = uuidv7();
    built.database
      .prepare(
        `INSERT INTO media(id,storage_key,display_name,state,bytes,sha256,mime,probe_json,duration_ms,created_at,playback_support)
    VALUES (?,?,'Test','published',4,?,'video/mp4','{}',60000,?,'direct')`,
      )
      .run(mediaId, "storage-" + mediaId, "b".repeat(64), fixedNow);
    const request = {
      commandId: uuidv7(),
      expectedRevision: 2,
      effectiveAtServerMs: fixedNow + 750,
      command: {
        kind: "select-vod",
        mediaId,
        departureDecision: "confirm-complete",
      },
    } as const;
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(() =>
      built.roomService.applyCommand(identity, {
        ...request,
        command: { ...request.command, departureDecision: "prompt" },
      }),
    ).toThrow("当前影片观看不足");
    expect(count("edge_transfer_jobs")).toBe(2);
    built.roomService.applyCommand(identity, request);
    built.roomService.applyCommand(identity, request);
    expect(count("edge_transfer_jobs")).toBe(3);
    expect(itemPreparation(queueId)).toEqual([
      "ready",
      "ready",
      "queued",
      "pending",
    ]);
    expect(itemPlayback(queueId)).toEqual([
      "incomplete",
      "completed",
      "upcoming",
      "upcoming",
    ]);
  });

  it("uses one idle slot after a completion and protects that same upcoming item", () => {
    const { itemIds, queueId, ownerId } = seedProgram(4);
    promoteReady(itemIds[0]!);
    promoteReady(itemIds[1]!);
    built.database
      .prepare(
        `UPDATE program_queue_items SET playback_state =
           CASE position WHEN 0 THEN 'incomplete' ELSE 'completed' END
         WHERE position < 2`,
      )
      .run();
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(itemPreparation(queueId)).toEqual([
      "ready",
      "ready",
      "queued",
      "pending",
    ]);
    promoteReady(itemIds[2]!);
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(automaticProtectedItemIds()).toEqual(
      new Set([itemIds[0], itemIds[2]]),
    );
    expect(count("edge_transfer_jobs")).toBe(3);
  });

  it("protects every retained replica even if they exceed the automatic budget", () => {
    const { itemIds, queueId, ownerId } = seedProgram(5);
    itemIds.slice(0, 3).forEach((id) => promoteReady(id));
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state = 'incomplete' WHERE position < 3",
      )
      .run();
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(automaticProtectedItemIds()).toEqual(new Set(itemIds.slice(0, 3)));
    expect(count("edge_transfer_jobs")).toBe(3);
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state = 'current' WHERE position = 1",
      )
      .run();
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(automaticProtectedItemIds()).toEqual(new Set(itemIds.slice(0, 3)));
    expect(count("edge_transfer_jobs")).toBe(3);
  });

  it.each(["evicted", "blocked", "pending", "failed"])(
    "does not refetch or reserve an inactive %s incomplete item",
    (state) => {
      const { itemIds, queueId, ownerId } = seedProgram(4);
      built.database
        .prepare(
          `UPDATE edge_transfer_jobs SET state = ?
         WHERE id = (SELECT transfer_job_id FROM program_queue_items WHERE position = 0)`,
        )
        .run(
          state === "blocked"
            ? "blocked_storage"
            : state === "pending"
              ? "cancelled"
              : state,
        );
      built.database
        .prepare(
          `UPDATE program_queue_items SET playback_state = 'incomplete',
           preparation_state = ? WHERE position = 0`,
        )
        .run(state);
      promoteReady(itemIds[1]!);
      built.database
        .prepare(
          "UPDATE program_queue_items SET playback_state = 'current' WHERE position = 1",
        )
        .run();
      built.programService.reconcilePrefetch(queueId, ownerId);
      expect(itemPreparation(queueId)).toEqual([
        state,
        "ready",
        "queued",
        "pending",
      ]);
      expect(count("edge_transfer_jobs")).toBe(3);
    },
  );

  it("reserves a manually requested unfinished transfer until it becomes ready", () => {
    const { itemIds, queueId, ownerId } = seedProgram(4);
    promoteReady(itemIds[1]!);
    built.database
      .prepare(
        `UPDATE program_queue_items SET playback_state =
           CASE position WHEN 0 THEN 'incomplete' ELSE 'current' END
         WHERE position < 2`,
      )
      .run();
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(itemPreparation(queueId)).toEqual([
      "queued",
      "ready",
      "pending",
      "pending",
    ]);
    promoteReady(itemIds[0]!);
    built.programService.reconcilePrefetch(queueId, ownerId);
    expect(automaticProtectedItemIds()).toEqual(new Set(itemIds.slice(0, 2)));
    expect(count("edge_transfer_jobs")).toBe(2);
  });

  it("binds a re-added cached episode beyond the window without uploading or pinning it", async () => {
    const { programService: service, roomService } = built;
    const login = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(login.sessionToken);
    const room = roomService.createAccountRoom(account);
    const identity = roomService.authenticate(login.sessionToken, room.roomId);
    const { itemIds, queueId, ownerId, agentId } = seedProgram(3);
    const cached = promoteReady(itemIds[0]!);
    const before = service.getActiveQueue()!;
    const after = service.removeItem(queueId, itemIds[0]!, before.revision);
    const jobs = count("edge_transfer_jobs");
    const tasks = count("edge_agent_tasks");
    const added = service.addItems(ownerId, after.revision, [
      before.items[0]!.catalogVersionId!,
      seedCatalogVersion(agentId, 4).versionId,
    ]);
    expect(added.items.slice(0, 2)).toEqual(after.items);
    expect(added.items[2]).toMatchObject({
      preparationState: "ready",
      transferId: cached.transferId,
      mediaId: cached.mediaId,
      pinned: false,
      watchCoverage: null,
    });
    expect(added.items[3]!.preparationState).toBe("pending");
    expect(replicaState(cached.replicaId)).toMatchObject({
      state: "eligible",
      protected_reason: null,
    });
    expect(count("edge_transfer_jobs")).toBe(jobs);
    expect(count("edge_agent_tasks")).toBe(tasks);
    const snapshot = roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: 0,
      effectiveAtServerMs: fixedNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: queueId,
        programItemId: added.items[2]!.id,
      },
    });
    expect(snapshot.media?.id).toBe(cached.mediaId);
    const active = service.getActiveQueue()!;
    expect(active.currentItemId).toBe(added.items[2]!.id);
    expect(active.items[3]!.preparationState).toBe("queued");
  });

  it("repairs only verified unbound pending episodes on add, never on read", () => {
    const { database: db, programService: service } = built;
    const { itemIds, agentId, ownerId } = seedProgram(9);
    const cached = itemIds.slice(2).map(promoteReady);
    service.recomputeActiveProtection();
    built.edgeEvictionService.requestEviction(cached[1]!.replicaId, 1, 1);
    // Model old queue rows created without a transfer binding.
    db.prepare(
      `UPDATE program_queue_items
       SET transfer_job_id = NULL, media_id = NULL, preparation_state = 'pending'
       WHERE position >= 2`,
    ).run();
    db.prepare("UPDATE media SET trashed_at = ? WHERE id = ?").run(
      fixedNow,
      cached[2]!.mediaId,
    );
    db.prepare(
      "UPDATE edge_cache_replicas SET source_sha256 = ? WHERE id = ?",
    ).run("f".repeat(64), cached[3]!.replicaId);
    db.prepare(
      "UPDATE edge_transfer_jobs SET declared_bytes = 8 WHERE id = ?",
    ).run(cached[4]!.transferId);
    db.prepare(
      "UPDATE edge_catalog_items SET source_state = 'missing' WHERE local_id = 'episode-8'",
    ).run();
    db.prepare(
      "UPDATE program_queue_items SET preparation_state = 'evicted' WHERE position = 8",
    ).run();
    const before = service.getActiveQueue()!;
    expect(before.items[2]!.preparationState).toBe("pending");
    const jobs = count("edge_transfer_jobs");
    const added = service.addItems(ownerId, before.revision, [
      seedCatalogVersion(agentId, 10).versionId,
    ]);
    expect(added.items[2]).toMatchObject({
      preparationState: "ready",
      mediaId: cached[0]!.mediaId,
      transferId: cached[0]!.transferId,
    });
    expect(added.items.slice(3, 9)).toEqual(before.items.slice(3));
    expect(count("edge_transfer_jobs")).toBe(jobs);
  });

  it("rejects stale hidden picks atomically and never prefetches a changed version", () => {
    const { database, programService: service } = built;
    const { agentId, ownerId, queueId } = seedProgram(3);
    const before = service.getActiveQueue()!;
    const first = seedCatalogVersion(agentId, 4);
    const stale = seedCatalogVersion(agentId, 5);
    database
      .prepare(
        "UPDATE edge_catalog_versions SET source_state='changed' WHERE id IN (?,?)",
      )
      .run(stale.versionId, before.items[2]!.catalogVersionId);
    expect(() =>
      service.addItems(ownerId, before.revision, [
        first.versionId,
        stale.versionId,
      ]),
    ).toThrow("第 2 项");
    expect(service.getActiveQueue()?.revision).toBe(before.revision);
    expect(service.getActiveQueue()?.items).toHaveLength(3);
    database
      .prepare(
        "UPDATE program_queue_items SET playback_state='completed' WHERE position=0",
      )
      .run();
    service.reconcilePrefetch(queueId, ownerId);
    expect(count("edge_transfer_jobs")).toBe(2);
  });

  it("keeps a shared ready replica protected when a removed item is re-added", () => {
    const { itemIds, queueId, ownerId } = seedProgram(2);
    const { replicaId } = promoteReady(itemIds[0]!);
    const service = built.programService;
    const before = service.getActiveQueue()!;
    const after = service.removeItem(queueId, itemIds[0]!, before.revision);
    const added = service.addItems(ownerId, after.revision, [
      before.items[0]!.catalogVersionId!,
    ]);
    expect(added.items[1]).toMatchObject({
      preparationState: "ready",
      transferId: before.items[0]!.transferId,
    });
    service.recomputeActiveProtection();
    expect(replicaState(replicaId)).toMatchObject({
      state: "protected",
      protected_reason: "program-window",
    });
    expect(count("edge_transfer_jobs")).toBe(2);
  });

  it("automatic recovery selects only an eligible cache, never window-protected, playing or pinned replicas", async () => {
    const login = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(login.sessionToken);
    const room = built.roomService.createAccountRoom(account);
    const fixture = seedProgram(5, account.account_id);
    const ready = fixture.itemIds
      .slice(0, 4)
      .map((itemId) => promoteReady(itemId));
    built.database
      .prepare(
        `UPDATE program_queue_items SET playback_state = 'incomplete'
         WHERE id = ?`,
      )
      .run(fixture.itemIds[0]);
    built.database
      .prepare(
        `UPDATE program_queue_items SET playback_state = 'current'
         WHERE id = ?`,
      )
      .run(fixture.itemIds[1]);
    built.database
      .prepare(
        `UPDATE room_state
         SET mode = 'vod', media_id = ?, program_queue_id = ?,
             current_program_item_id = ? WHERE room_id = ?`,
      )
      .run(ready[1]!.mediaId, fixture.queueId, fixture.itemIds[1], room.roomId);
    built.database
      .prepare("UPDATE program_queue_items SET pinned = 1 WHERE id = ?")
      .run(fixture.itemIds[2]);
    built.database
      .prepare("UPDATE edge_cache_replicas SET pinned = 1 WHERE id = ?")
      .run(ready[2]!.replicaId);
    built.programService.recomputeActiveProtection();

    expect(automaticProtectedItemIds()).toEqual(
      new Set([fixture.itemIds[0], fixture.itemIds[1]]),
    );
    expect(replicaState(ready[2]!.replicaId)).toMatchObject({
      state: "protected",
      pinned: 1,
      protected_reason: "manual-and-program-pin",
    });
    expect(replicaState(ready[3]!.replicaId)).toMatchObject({
      state: "eligible",
      pinned: 0,
      protected_reason: null,
    });
    // 即使状态账本异常把播放中副本降成 eligible，活动 room_state 仍必须
    // 作为最后一道删除护栏；放大它的体积，确保没有护栏时它会优先中选。
    built.database
      .prepare(
        `UPDATE edge_cache_replicas SET state = 'eligible', protected_reason = NULL
         WHERE id = ?`,
      )
      .run(ready[1]!.replicaId);
    built.database
      .prepare("UPDATE media SET bytes = 100 WHERE id = ?")
      .run(ready[1]!.mediaId);

    const blockedTransferId = createBlockedTransferForItem(
      fixture.itemIds[4]!,
      fixture.agentId,
      fixture.ownerId,
    );
    const eviction = new EdgeEvictionService(
      built.database,
      built.edgeTaskService,
      join(root, "media"),
      join(root, "trash"),
      () => fixedNow,
      () => 0,
    );
    eviction.reconcile();

    expect(
      built.database
        .prepare(
          `SELECT cache_replica_id FROM edge_eviction_jobs
           WHERE state IN ('queued', 'verifying_source', 'evicting')`,
        )
        .all(),
    ).toEqual([{ cache_replica_id: ready[3]!.replicaId }]);
    expect(
      built.database
        .prepare("SELECT state FROM edge_transfer_jobs WHERE id = ?")
        .get(blockedTransferId),
    ).toEqual({ state: "blocked_storage" });
  });
});

describe("Host item preparation", () => {
  it.each(["manual", "program", "window", "playing", "recovering"])(
    "stops an old eviction before touching a newly protected %s replica",
    async (reason) => {
      const { database: db, edgeEvictionService: eviction } = built;
      const { itemIds } = seedProgram(3);
      const id = itemIds[2]!;
      const { replicaId, mediaId } = promoteReady(id);
      built.programService.recomputeActiveProtection();
      const { evictionId } = eviction.requestEviction(replicaId, 1, 1);
      if (reason === "manual") eviction.setPinned(replicaId, 1, 1, true);
      if (reason === "program")
        db.prepare("UPDATE program_queue_items SET pinned=1 WHERE id=?").run(
          id,
        );
      if (reason === "window")
        db.prepare(
          "UPDATE program_queue_items SET playback_state='completed' WHERE position=0",
        ).run();
      if (reason === "playing") {
        const login = await built.authService.login(
          "Host",
          "host-test-password-24-characters",
          "127.0.0.1",
        );
        const room = built.roomService.createAccountRoom(
          built.authService.authenticate(login.sessionToken),
        );
        db.prepare(
          "UPDATE room_state SET mode='vod', media_id=? WHERE room_id=?",
        ).run(mediaId, room.roomId);
      }
      if (reason === "recovering") {
        db.prepare(
          "UPDATE edge_eviction_jobs SET state='evicting' WHERE id=?",
        ).run(evictionId);
        db.prepare(
          "UPDATE edge_cache_replicas SET state='evicting' WHERE id=?",
        ).run(replicaId);
        db.prepare(
          "UPDATE program_queue_items SET playback_state='incomplete' WHERE id=?",
        ).run(id);
      }
      eviction.reconcile();
      expect(
        db
          .prepare("SELECT state,error_code FROM edge_eviction_jobs WHERE id=?")
          .get(evictionId),
      ).toEqual({
        state: reason === "recovering" ? "failed" : "cancelled",
        error_code: "EDGE_CACHE_PROTECTED",
      });
      expect(
        db.prepare("SELECT trashed_at FROM media WHERE id=?").get(mediaId),
      ).toEqual({ trashed_at: null });
      expect(
        itemPreparation(built.programService.getActiveQueue()!.id)[2],
      ).toBe("ready");
    },
  );
  it.each(["incomplete", "upcoming", "completed"])(
    "reopens only a cancelled manual %s preparation, without automatic restart",
    async (playback) => {
      const { request, headers, queue, itemId, first, account } =
        await evictedFixture();
      const { database: db, programService: service } = built;
      const cancel = async (transfer: string) => {
        const response = await built.app.inject({
          method: "POST",
          url: `/api/v1/admin/edge/transfers/${transfer}/cancel`,
          headers,
        });
        expect(response.statusCode).toBe(204);
      };
      db.prepare(
        "UPDATE program_queue_items SET playback_state=? WHERE id=?",
      ).run(playback, itemId);
      // Reuse an already running automatic upcoming transfer for the Host action.
      if (playback === "upcoming") {
        service.reconcilePrefetch(queue.id, account.account_id);
        db.prepare(
          "UPDATE program_queue_items SET preparation_state='evicted',transfer_job_id=? WHERE id=?",
        ).run(first.transferId, itemId);
      }
      expect((await request()).statusCode).toBe(200);
      expect(count("edge_transfer_jobs")).toBe(3);
      const prepared = service.getActiveQueue()!;
      const episode = prepared.items[0]!;
      await cancel(episode.transferId!);
      await cancel(prepared.items[1]!.transferId!);
      const cancelled = service.getActiveQueue()!;
      expect(cancelled.items[0]).toEqual({
        ...episode,
        preparationState: "evicted",
      });
      expect(cancelled.items[1]!.preparationState).toBe("failed");
      const again = () =>
        service.reconcilePrefetch(queue.id, account.account_id);
      again();
      again();
      expect(service.getActiveQueue()!.items.slice(0, 2)).toEqual(
        cancelled.items.slice(0, 2),
      );
      const tasks = count("edge_agent_tasks");
      expect((await request({}, cancelled.revision)).statusCode).toBe(200);
      expect(count("edge_agent_tasks")).toBe(tasks + 1);
      const next = service.getActiveQueue()!.items[0]!;
      expect(next.transferId).not.toBe(episode.transferId);
      expect(next.watchCoverage).toEqual(episode.watchCoverage);
      // Missing evidence or an older audit for the same item must not be trusted.
      db.prepare("DELETE FROM audit_events WHERE target_id=?").run(
        `${itemId}:${next.transferId}`,
      );
      await cancel(next.transferId!);
      expect(service.getActiveQueue()!.items[0]!.preparationState).toBe(
        "failed",
      );
    },
  );

  it("keeps replica and item pins independent, including a legacy double pin", async () => {
    const { request, headers, queue, itemId } = await evictedFixture();
    const { database: db, programService: service } = built;
    db.prepare(
      "UPDATE program_queue_items SET playback_state='completed' WHERE id=?",
    ).run(itemId);
    expect((await request()).statusCode).toBe(200);
    const { replicaId } = promoteReady(itemId);
    const revision = () => service.getActiveQueue()!.revision;
    const pin = (pinned: boolean) =>
      service.setItemPinned(queue.id, itemId, revision(), pinned);
    const cachePin = async (pinned: boolean) => {
      const state = db
        .prepare(
          "SELECT generation AS expectedGeneration, row_version AS expectedRowVersion FROM edge_cache_replicas WHERE id=?",
        )
        .get(replicaId) as {
        expectedGeneration: number;
        expectedRowVersion: number;
      };
      const response = await built.app.inject({
        method: "PATCH",
        url: `/api/v1/admin/edge/cache/${replicaId}`,
        headers,
        payload: { ...state, pinned },
      });
      expect(response.statusCode).toBe(204);
    };
    const expectPin = (manual: boolean, reason: string | null) =>
      expect(replicaState(replicaId)).toEqual({
        pinned: Number(manual),
        protected_reason: reason,
        state: reason ? "protected" : "eligible",
      });
    service.recomputeActiveProtection();
    expectPin(false, "program-pin");
    db.prepare("UPDATE edge_cache_replicas SET pinned=1 WHERE id=?").run(
      replicaId,
    );
    pin(false);
    expectPin(true, "manual-pin");
    pin(true);
    expectPin(true, "manual-and-program-pin");
    await cachePin(false);
    expectPin(false, "program-pin");
    await cachePin(true);
    expectPin(true, "manual-and-program-pin");
    service.removeItem(queue.id, itemId, revision());
    expectPin(true, "manual-pin");
    await cachePin(false);
    expectPin(false, null);
  });

  it("rejects an entire add request while a removed transfer is still cancelling", () => {
    const { agentId, queueId, ownerId, itemIds } = seedProgram(2);
    const { programService: service, database: db } = built;
    const before = service.getActiveQueue()!;
    db.prepare("UPDATE edge_agent_tasks SET state='leased'").run();
    const removed = service.removeItem(queueId, itemIds[0]!, before.revision);
    const batch = [
      seedCatalogVersion(agentId, 3).versionId,
      before.items[0]!.catalogVersionId!,
    ];
    expect(() => service.addItems(ownerId, removed.revision, batch)).toThrow(
      "正在取消",
    );
    expect(service.getActiveQueue()).toEqual(removed);
    expect(count("edge_transfer_jobs")).toBe(2);
  });
  it.each([true, false])(
    "manually prepares a removed and re-added episode outside the window (digest known: %s)",
    (knownDigest) => {
      const { queueId, ownerId, itemIds } = seedProgram(3);
      const { database: db, programService: service } = built;
      const before = service.getActiveQueue()!;
      const version = before.items[2]!.catalogVersionId!;
      if (!knownDigest)
        db.prepare(
          "UPDATE edge_catalog_versions SET sha256=NULL, last_verified_at=NULL WHERE id=?",
        ).run(version);
      const prepared = service.prepareItem(
        queueId,
        itemIds[2]!,
        before.revision,
        ownerId,
      );
      const old = prepared.items[2]!;
      const removed = service.removeItem(queueId, old.id, prepared.revision);
      const added = service.addItems(ownerId, removed.revision, [version]);
      const fresh = added.items[2]!;
      expect(fresh.id).not.toBe(old.id);
      expect(fresh).toMatchObject({
        preparationState: "pending",
        transferId: null,
        pinned: false,
      });
      service.reconcilePrefetch(queueId, ownerId);
      expect(count("edge_agent_tasks")).toBe(3);
      const request = () =>
        service.prepareItem(queueId, fresh.id, added.revision, ownerId);
      const owner = db.prepare(
        "UPDATE edge_transfer_jobs SET owner_account_id=? WHERE id=?",
      );
      owner.run(null, old.transferId);
      expect(request).toThrow("无法核实上次取消");
      owner.run(ownerId, old.transferId);
      const source = db.prepare(
        "UPDATE edge_catalog_versions SET mtime_ms=? WHERE id=?",
      );
      source.run(fixedNow, version);
      expect(request).toThrow("无法核实上次取消");
      source.run(fixedNow - 1000, version);
      const link = db.prepare(
        "UPDATE program_queue_items SET transfer_job_id=? WHERE id=?",
      );
      link.run(null, old.id);
      expect(request).toThrow("无法核实上次取消");
      link.run(old.transferId, old.id);
      const lease = db.prepare(
        "UPDATE edge_agent_tasks SET lease_until=? WHERE json_extract(payload_json, '$.edgeTransferId')=?",
      );
      lease.run(fixedNow + 1_000, old.transferId);
      expect(request).toThrow("无法核实上次取消");
      lease.run(null, old.transferId);
      db.prepare(
        `INSERT INTO uploads(id,owner_admin_id,state,declared_bytes,reserved_bytes,
           source,expires_at,created_at,edge_job_id)
         SELECT ?,id,'cancelled',4,8,'tus',?,?,? FROM admin_users LIMIT 1`,
      ).run(uuidv7(), fixedNow, fixedNow, old.transferId);
      expect(request).toThrow("传输状态已变化");
      db.prepare("UPDATE uploads SET reserved_bytes=0 WHERE edge_job_id=?").run(
        old.transferId,
      );
      expect(service.getActiveQueue()).toEqual(added);
      const next = request();
      expect(next.items.slice(0, 2)).toEqual(before.items.slice(0, 2));
      expect(next.items[2]).toMatchObject({
        id: fresh.id,
        preparationState: "queued",
        pinned: true,
      });
      expect(next.items[2]!.transferId).not.toBe(old.transferId);
      expect(request).toThrow("节目单版本已经变化");
      expect(count("edge_agent_tasks")).toBe(4);
      expect(
        db
          .prepare("SELECT state FROM edge_transfer_jobs WHERE id=?")
          .get(old.transferId),
      ).toEqual({ state: "cancelled" });
    },
  );

  it("explicitly prepares only episode three without departing or displacing either protected episode", async () => {
    const login = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(login.sessionToken);
    const { roomId } = built.roomService.createAccountRoom(account);
    const identity = built.roomService.authenticate(login.sessionToken, roomId);
    const { queueId, itemIds, ownerId } = seedProgram(4, account.account_id);
    const service = built.programService;
    for (const [index, id] of itemIds.slice(0, 2).entries()) {
      promoteReady(id);
      built.roomService.applyCommand(identity, {
        commandId: uuidv7(),
        expectedRevision: index,
        effectiveAtServerMs: fixedNow + 750,
        command: {
          kind: "activate-queue-item",
          programQueueId: queueId,
          programItemId: id,
          departureDecision: "continue-incomplete",
        },
      });
    }
    const snapshot = built.roomService.getSnapshot(roomId);
    const before = service.getActiveQueue()!;
    const third = before.items[2]!;
    const request = (expectedRevision: number) =>
      built.app.inject({
        method: "POST",
        url: `/api/v1/admin/program/${queueId}/items/${third.id}/prepare`,
        headers: {
          cookie: `__Host-sw_session=${login.sessionToken}`,
          origin,
          "x-csrf-token": login.csrfToken,
        },
        payload: { expectedRevision },
      });
    const result = await request(before.revision);
    expect(result.statusCode).toBe(200);
    const after = service.getActiveQueue()!;
    expect(result.json()).toEqual(after);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.items[2]).toMatchObject({
      preparationState: "queued",
      playbackState: "upcoming",
      pinned: true,
    });
    expect((await request(before.revision)).statusCode).toBe(409);
    expect((await request(after.revision)).statusCode).toBe(409);
    const { replicaId } = promoteReady(third.id);
    service.reconcilePrefetch(queueId, ownerId);
    expect(replicaState(replicaId)).toMatchObject({
      state: "protected",
      protected_reason: "program-pin",
    });
    expect(automaticProtectedItemIds()).toEqual(new Set(itemIds.slice(0, 2)));
    const latest = service.getActiveQueue()!;
    expect(latest.items.slice(0, 2)).toEqual(before.items.slice(0, 2));
    expect(latest.items[3]).toEqual(before.items[3]);
    expect(built.roomService.getSnapshot(roomId)).toEqual(snapshot);
    expect(count("edge_transfer_jobs")).toBe(3);
    expect(count("edge_agent_tasks")).toBe(3);
  });

  it("allows a first scan without a digest and only reopens its audited manual cancellation", () => {
    const { queueId, ownerId } = seedProgram(4);
    const { database: db, programService: service } = built;
    const third = service.getActiveQueue()!.items[2]!;
    db.prepare(
      "UPDATE edge_catalog_versions SET sha256=NULL, last_verified_at=NULL WHERE id=?",
    ).run(third.catalogVersionId);
    const request = () =>
      service.prepareItem(
        queueId,
        third.id,
        service.getActiveQueue()!.revision,
        ownerId,
      ).items[2]!;
    const first = request();
    const task = db
      .prepare(
        "SELECT payload_json FROM edge_agent_tasks WHERE json_extract(payload_json, '$.edgeTransferId')=?",
      )
      .get(first.transferId) as { payload_json: string };
    expect(JSON.parse(task.payload_json)).toMatchObject({
      catalogVersionId: third.catalogVersionId,
      expectedSha256: null,
      expectedBytes: 4,
      expectedMtimeMs: fixedNow - 1000,
      localId: "episode-3",
    });
    service.requestTransferCancellation(first.transferId!);
    service.reconcilePrefetch(queueId, ownerId);
    expect(count("edge_transfer_jobs")).toBe(3);
    const second = request();
    expect(second.transferId).not.toBe(first.transferId);
    service.requestTransferCancellation(second.transferId!);
    db.prepare("DELETE FROM audit_events WHERE target_id=?").run(
      `${third.id}:${second.transferId}`,
    );
    expect(request).toThrow("家庭原片已变化或无法核实");
    expect(count("edge_agent_tasks")).toBe(4);
  });

  it("refuses a stale or partially bound pending choice; reuses exact active work", () => {
    const { queueId, ownerId } = seedProgram(4);
    const { database: db, programService: service } = built;
    const queue = service.getActiveQueue()!;
    const third = queue.items[2]!;
    const request = () =>
      service.prepareItem(queueId, third.id, queue.revision, ownerId);
    const version = db.prepare(
      "UPDATE edge_catalog_items SET current_version_id=? WHERE local_id='episode-3'",
    );
    version.run(queue.items[3]!.catalogVersionId);
    expect(request).toThrow("家庭原片已变化或无法核实");
    version.run(third.catalogVersionId);
    const bind = db.prepare(
      "UPDATE program_queue_items SET transfer_job_id=? WHERE id=?",
    );
    bind.run(queue.items[0]!.transferId, third.id);
    expect(request).toThrow("只能准备");
    bind.run(null, third.id);
    const prepared = request();
    const transferId = prepared.items[2]!.transferId;
    db.prepare(
      "UPDATE program_queue_items SET transfer_job_id=NULL, preparation_state='pending' WHERE id=?",
    ).run(third.id);
    const taskState = db.prepare(
      "UPDATE edge_agent_tasks SET state=? WHERE json_extract(payload_json, '$.edgeTransferId')=?",
    );
    taskState.run("failed", transferId);
    const reuse = () =>
      service.prepareItem(queueId, third.id, prepared.revision, ownerId);
    expect(reuse).toThrow("传输状态已变化");
    taskState.run("queued", transferId);
    const rebound = reuse();
    expect(rebound.items[2]!.transferId).toBe(transferId);
    expect(count("edge_agent_tasks")).toBe(3);
  });

  it("refuses missing hashes on evicted checkpoints and superseded transfers", async () => {
    const { request, first, queue, agentId, account } = await evictedFixture();
    const db = built.database;
    const versionId = queue.items[0]!.catalogVersionId!;
    const hash = db.prepare(
      "UPDATE edge_catalog_versions SET sha256=? WHERE id=?",
    );
    const expected = db.prepare(
      "UPDATE edge_transfer_jobs SET expected_sha256=? WHERE id=?",
    );
    hash.run(null, versionId);
    expected.run(null, first.transferId);
    expect((await request()).statusCode).toBe(409);
    const digest = "1".padStart(64, "0");
    hash.run(digest, versionId);
    expected.run(digest, first.transferId);
    const newer = uuidv7();
    insertTransfer(
      newer,
      agentId,
      versionId,
      account.account_id,
      "blocked_storage",
      digest,
      null,
    );
    db.prepare(
      "UPDATE edge_transfer_jobs SET state='failed', created_at=? WHERE id=?",
    ).run(fixedNow + 1, newer);
    expect((await request()).statusCode).toBe(409);
    expect(built.programService.getActiveQueue()).toEqual(queue);
    expect(count("edge_agent_tasks")).toBe(2);
  });

  it("never starts a second upload while a previous lease or storage reservation is outstanding", async () => {
    const { request, first, queue } = await evictedFixture();
    const db = built.database;
    const state = db.prepare(
      "UPDATE edge_agent_tasks SET state=? WHERE json_extract(payload_json, '$.edgeTransferId')=?",
    );
    state.run("leased", first.transferId);
    expect((await request()).statusCode).toBe(409);
    state.run("completed", first.transferId);
    db.prepare(
      `INSERT INTO uploads(id,owner_admin_id,state,declared_bytes,reserved_bytes,
         source,expires_at,created_at,edge_job_id)
       SELECT ?,id,'failed',4,8,'tus',?,?,? FROM admin_users LIMIT 1`,
    ).run(uuidv7(), fixedNow, fixedNow, first.transferId);
    expect((await request()).statusCode).toBe(409);
    expect(built.programService.getActiveQueue()).toEqual(queue);
    expect(count("edge_agent_tasks")).toBe(2);
    db.prepare("UPDATE uploads SET reserved_bytes=0 WHERE edge_job_id=?").run(
      first.transferId,
    );
    expect((await request()).statusCode).toBe(200);
  });

  it("prepares only the requested item under host, CSRF and revision checks", async () => {
    const { request, itemId, queue, login } = await evictedFixture();
    expect((await request({ cookie: "" })).statusCode).toBe(401);
    const csrf = await request({ "x-csrf-token": "" });
    expect(csrf.statusCode).toBe(401);
    expect(csrf.body).toContain("CSRF_INVALID");
    expect((await request({}, queue.revision + 1)).statusCode).toBe(409);
    const role = built.database.prepare(
      "UPDATE accounts SET role = ? WHERE id = ?",
    );
    role.run("viewer", login.account.id);
    expect((await request()).statusCode).toBe(403);
    role.run("host", login.account.id);
    expect(count("edge_transfer_jobs")).toBe(2);
    const result = await request();
    expect(result.statusCode).toBe(200);
    const updated = built.programService.getActiveQueue()!;
    expect(result.json()).toEqual(updated);
    expect(updated.revision).toBe(queue.revision + 1);
    expect(updated.items[0]).toMatchObject({
      id: itemId,
      preparationState: "queued",
      playbackState: "incomplete",
      pinned: false,
      watchCoverage: queue.items[0]!.watchCoverage,
    });
    expect(updated.items.slice(1)).toEqual(queue.items.slice(1));
    expect(updated.items[0]!.transferId).not.toBe(queue.items[0]!.transferId);
    expect((await request()).statusCode).toBe(409);
    expect((await request({}, updated.revision)).statusCode).toBe(409);
    expect(count("edge_transfer_jobs")).toBe(3);
    expect(count("edge_agent_tasks")).toBe(3);
    const task = built.database
      .prepare(
        "SELECT payload_json FROM edge_agent_tasks WHERE json_extract(payload_json, '$.edgeTransferId') = ?",
      )
      .get(updated.items[0]!.transferId) as { payload_json: string };
    expect(JSON.parse(task.payload_json)).toMatchObject({
      kind: "upload",
      catalogVersionId: queue.items[0]!.catalogVersionId,
      localId: "episode-1",
      expectedSha256: "1".padStart(64, "0"),
    });
  });

  it("rolls back on failed enqueue and rejects a changed source, disabled agent, removed item and inactive queue", async () => {
    const { request, queue, itemId, agentId, first, account } =
      await evictedFixture();
    const { database: db, programService: service } = built;
    db.exec(
      "CREATE TEMP TRIGGER fail_enqueue BEFORE INSERT ON edge_agent_tasks BEGIN SELECT RAISE(ABORT, 'task unavailable'); END",
    );
    expect(() =>
      service.prepareItem(queue.id, itemId, queue.revision, account.account_id),
    ).toThrow("task unavailable");
    expect(service.getActiveQueue()).toEqual(queue);
    db.exec("DROP TRIGGER fail_enqueue");
    db.prepare(
      "UPDATE edge_transfer_jobs SET expected_sha256 = ? WHERE id = ?",
    ).run("a".repeat(64), first.transferId);
    expect((await request()).statusCode).toBe(409);
    db.prepare(
      "UPDATE edge_transfer_jobs SET expected_sha256 = ? WHERE id = ?",
    ).run("1".padStart(64, "0"), first.transferId);
    db.prepare(
      "UPDATE edge_catalog_versions SET source_state = 'changed'",
    ).run();
    expect((await request()).statusCode).toBe(409);
    db.prepare(
      "UPDATE edge_catalog_versions SET source_state = 'present'",
    ).run();
    db.prepare("UPDATE edge_catalog_items SET source_state = 'missing'").run();
    expect((await request()).body).toContain("EDGE_SOURCE_UNAVAILABLE");
    db.prepare("UPDATE edge_catalog_items SET source_state = 'present'").run();
    db.prepare("UPDATE edge_agent_tokens SET expires_at = ?").run(fixedNow);
    expect((await request()).body).toContain("EDGE_AGENT_UNAVAILABLE");
    db.prepare("UPDATE edge_agent_tokens SET expires_at = NULL").run();
    db.prepare("UPDATE edge_agents SET enabled = 0 WHERE id = ?").run(agentId);
    expect((await request()).body).toContain("EDGE_AGENT_UNAVAILABLE");
    db.prepare(
      "UPDATE program_queue_items SET playback_state = 'removed' WHERE id = ?",
    ).run(itemId);
    expect((await request()).statusCode).toBe(404);
    db.prepare("UPDATE program_queues SET state = 'cleared'").run();
    expect((await request()).body).toContain("PROGRAM_CLOSED");
    expect(count("edge_transfer_jobs")).toBe(2);
    expect(count("edge_agent_tasks")).toBe(2);
  });

  it.each(["queued", "blocked_storage", "ready"])(
    "reuses %s for the same source and keeps completed items completed",
    async (state) => {
      const { request, itemId, first, queue } = await evictedFixture();
      const db = built.database;
      expect((await request()).statusCode).toBe(200);
      const current = built.programService.getActiveQueue()!;
      const transferId = current.items[0]!.transferId!;
      const replica = state === "ready" ? promoteReady(itemId) : null;
      db.prepare("UPDATE edge_transfer_jobs SET state = ? WHERE id = ?").run(
        state,
        transferId,
      );
      db.prepare(
        "UPDATE program_play_history SET completion_kind='manual', completed_at=? WHERE program_item_id = ?",
      ).run(fixedNow, itemId);
      db.prepare(
        "UPDATE program_queue_items SET playback_state='completed', preparation_state='evicted', media_id=NULL, transfer_job_id=? WHERE id=?",
      ).run(first.transferId, itemId);
      if (replica) {
        db.prepare("UPDATE media SET trashed_at = ? WHERE id = ?").run(
          fixedNow,
          replica.mediaId,
        );
        expect((await request({}, current.revision)).statusCode).toBe(409);
        db.prepare("UPDATE media SET trashed_at = NULL WHERE id = ?").run(
          replica.mediaId,
        );
        db.prepare(
          "UPDATE edge_cache_replicas SET state = 'evicting' WHERE id = ?",
        ).run(replica.replicaId);
        expect((await request({}, current.revision)).statusCode).toBe(409);
        db.prepare(
          "UPDATE edge_cache_replicas SET state = 'ready' WHERE id = ?",
        ).run(replica.replicaId);
      }
      const result = await request({}, current.revision);
      expect(result.statusCode).toBe(200);
      expect(built.programService.getActiveQueue()!.items[0]).toMatchObject({
        id: itemId,
        transferId,
        playbackState: "completed",
        pinned: true,
        watchCoverage: {
          historyId: queue.items[0]!.watchCoverage!.historyId,
          completionKind: "manual",
        },
        mediaId: replica?.mediaId ?? null,
        preparationState: state === "blocked_storage" ? "blocked" : state,
      });
      expect(count("edge_transfer_jobs")).toBe(3);
      expect(count("edge_agent_tasks")).toBe(3);
      if (replica)
        expect(replicaState(replica.replicaId)).toMatchObject({
          state: "protected",
          protected_reason: "program-pin",
        });
    },
  );

  it("protects manually recovered upcoming items even outside the automatic window", async () => {
    const { request, itemId } = await evictedFixture();
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state='upcoming', position=5 WHERE id=?",
      )
      .run(itemId);
    expect((await request()).statusCode).toBe(200);
    const { replicaId } = promoteReady(itemId);
    built.programService.recomputeActiveProtection();
    expect(replicaState(replicaId)).toMatchObject({
      state: "protected",
      protected_reason: "program-pin",
    });
  });

  it.each(["identical", "digest", "duration", "zero"])(
    "only resumes a proven equivalent replacement: %s",
    async (scenario) => {
      const { login, account, request, itemId, queue, first } =
        await evictedFixture();
      const db = built.database;
      const historyId = queue.items[0]!.watchCoverage!.historyId;
      if (scenario === "zero")
        db.prepare(
          "UPDATE program_play_history SET last_position_ms = 0, covered_ms = 0 WHERE id = ?",
        ).run(historyId);
      expect((await request()).statusCode).toBe(200);
      const { mediaId } = promoteReady(itemId);
      if (scenario === "digest")
        db.prepare("UPDATE media SET sha256 = ? WHERE id = ?").run(
          "a".repeat(64),
          mediaId,
        );
      if (scenario === "duration")
        db.prepare("UPDATE media SET duration_ms = 99999 WHERE id = ?").run(
          mediaId,
        );
      built.programService.recomputeActiveProtection();
      const same = scenario === "identical";
      expect(
        built.programService.getActiveQueue()!.items[0]!.watchCoverage!
          .resumePositionSec,
      ).toBe(same ? 10 : null);
      const { roomId } = built.roomService.createAccountRoom(account);
      const identity = built.roomService.authenticate(
        login.sessionToken,
        roomId,
      );
      const activate = (options: {
        resumeHistoryId?: string;
        restartHistoryId?: string;
      }) =>
        built.roomService.applyCommand(identity, {
          commandId: uuidv7(),
          expectedRevision: 0,
          effectiveAtServerMs: fixedNow + 750,
          command: {
            kind: "activate-queue-item",
            programQueueId: queue.id,
            programItemId: itemId,
            ...options,
          },
        });
      expect(() => activate({})).toThrow("续播记录已变化");
      expect(() => activate({ restartHistoryId: uuidv7() })).toThrow(
        "续播记录已变化",
      );
      if (!same)
        expect(() => activate({ resumeHistoryId: historyId })).toThrow(
          "续播记录已变化",
        );
      const snapshot = activate(
        same ? { resumeHistoryId: historyId } : { restartHistoryId: historyId },
      );
      expect(snapshot.media?.id).toBe(mediaId);
      expect(snapshot.transport?.positionSec).toBe(same ? 10 : 0);
      expect(
        built.programService.getActiveQueue()!.items[0]!.watchCoverage!
          .coveredMs,
      ).toBe(same ? 10000 : 0);
      expect(
        db
          .prepare(
            "SELECT media_id, completion_kind FROM program_play_history WHERE id=?",
          )
          .get(historyId),
      ).toEqual({ media_id: first.mediaId, completion_kind: "incomplete" });
    },
  );
});

async function evictedFixture() {
  const login = await built.authService.login(
    "Host",
    "host-test-password-24-characters",
    "127.0.0.1",
  );
  const account = built.authService.authenticate(login.sessionToken);
  const { queueId, itemIds, agentId } = seedProgram(4, account.account_id);
  const itemId = itemIds[0]!;
  const first = promoteReady(itemId);
  const { roomId } = built.roomService.createAccountRoom(account);
  const identity = built.roomService.authenticate(login.sessionToken, roomId);
  const snapshot = built.roomService.applyCommand(identity, {
    commandId: uuidv7(),
    expectedRevision: 0,
    effectiveAtServerMs: fixedNow + 750,
    command: {
      kind: "activate-queue-item",
      programQueueId: queueId,
      programItemId: itemId,
    },
  });
  for (const sequence of [0, 1]) {
    built.programService.recordProgress(roomId, {
      programQueueId: queueId,
      programItemId: itemId,
      mediaId: first.mediaId,
      roomRevision: snapshot.revision,
      sequence,
      positionSec: sequence * 10,
      playing: true,
      rate: 1,
      sampledAtClientMs: sequence * 10_000,
    });
  }
  built.roomService.closeByHost(identity);
  built.database
    .prepare("UPDATE media SET trashed_at = ? WHERE id = ?")
    .run(fixedNow, first.mediaId);
  built.database
    .prepare(
      "UPDATE edge_cache_replicas SET media_id = NULL, state = 'evicted' WHERE id = ?",
    )
    .run(first.replicaId);
  built.database
    .prepare(
      "UPDATE edge_transfer_jobs SET media_id = NULL, state = 'evicted' WHERE id = ?",
    )
    .run(first.transferId);
  built.database
    .prepare(
      "UPDATE program_queue_items SET media_id = NULL, preparation_state = 'evicted' WHERE id = ?",
    )
    .run(itemId);
  const queue = built.programService.getActiveQueue()!;
  const hostHeaders = {
    cookie: `__Host-sw_session=${login.sessionToken}`,
    origin,
    "x-csrf-token": login.csrfToken,
  };
  const request = (
    headers: Record<string, string> = {},
    expectedRevision = queue.revision,
  ) =>
    built.app.inject({
      method: "POST",
      url: `/api/v1/admin/program/${queueId}/items/${itemId}/prepare`,
      headers: { ...hostHeaders, ...headers },
      payload: { expectedRevision },
    });
  return {
    login,
    account,
    first,
    queue,
    itemId,
    agentId,
    request,
    headers: hostHeaders,
  };
}

function seedProgram(count: number, ownerId = hostId()) {
  const agent = built.edgeAuthService.enroll({
    displayName: "SimpleServer",
    softwareVersion: "0.1.0",
  });
  const versions = Array.from({ length: count }, (_, index) =>
    seedCatalogVersion(agent.agentId, index + 1),
  );
  const queue = built.programService.getOrCreateActiveQueue(ownerId);
  const updated = built.programService.addItems(
    ownerId,
    queue.revision,
    versions.map((version) => version.versionId),
  );
  return {
    agentId: agent.agentId,
    ownerId,
    queueId: updated.id,
    itemIds: updated.items.map((item) => item.id),
  };
}

function seedCatalogVersion(agentId: string, episode: number) {
  const itemId = uuidv7();
  const versionId = uuidv7();
  const sha256 = episode.toString(16).padStart(64, "0");
  built.database
    .prepare(
      `INSERT INTO edge_catalog_items(
         id, agent_id, local_id, relative_path, display_name, source_state,
         first_seen_at, last_seen_at, missing_at, created_at, updated_at,
         current_version_id
       ) VALUES (?, ?, ?, ?, ?, 'present', ?, ?, NULL, ?, ?, NULL)`,
    )
    .run(
      itemId,
      agentId,
      `episode-${episode}`,
      `Series/Episode ${episode}.mp4`,
      `Episode ${episode}.mp4`,
      fixedNow,
      fixedNow,
      fixedNow,
      fixedNow,
    );
  built.database
    .prepare(
      `INSERT INTO edge_catalog_versions(
         id, catalog_item_id, version_number, bytes, mtime_ms, sha256,
         source_state, first_seen_at, last_verified_at, missing_at, created_at
       ) VALUES (?, ?, 1, 4, ?, ?, 'present', ?, ?, NULL, ?)`,
    )
    .run(
      versionId,
      itemId,
      fixedNow - 1000,
      sha256,
      fixedNow,
      fixedNow,
      fixedNow,
    );
  built.database
    .prepare(
      "UPDATE edge_catalog_items SET current_version_id = ? WHERE id = ?",
    )
    .run(versionId, itemId);
  return { versionId, sha256 };
}

function promoteReady(itemId: string) {
  const item = built.database
    .prepare(
      `SELECT i.catalog_version_id, i.transfer_job_id, i.position,
              v.sha256, c.agent_id
       FROM program_queue_items i
       JOIN edge_catalog_versions v ON v.id = i.catalog_version_id
       JOIN edge_catalog_items c ON c.id = v.catalog_item_id
       WHERE i.id = ?`,
    )
    .get(itemId) as {
    readonly catalog_version_id: string;
    readonly transfer_job_id: string | null;
    readonly position: number;
    readonly sha256: string;
    readonly agent_id: string;
  };
  const transferId = item.transfer_job_id ?? uuidv7();
  const mediaId = uuidv7();
  const replicaId = uuidv7();
  built.database
    .prepare(
      `INSERT INTO media(
         id, storage_key, display_name, state, bytes, sha256, mime,
         probe_json, duration_ms, created_at, trashed_at, playback_support
       ) VALUES (?, ?, ?, 'published', 4, ?, 'video/mp4', '{}', 100000,
                 ?, NULL, 'direct')`,
    )
    .run(
      mediaId,
      `storage-${mediaId}`,
      `Episode ${item.position + 1}`,
      item.sha256,
      fixedNow,
    );
  if (!item.transfer_job_id) {
    insertTransfer(
      transferId,
      item.agent_id,
      item.catalog_version_id,
      hostId(),
      "ready",
      item.sha256,
      mediaId,
    );
  } else {
    built.database
      .prepare(
        `UPDATE edge_transfer_jobs
         SET state = 'ready', media_id = ?, transferred_bytes = declared_bytes,
             ready_at = ?, finished_at = ? WHERE id = ?`,
      )
      .run(mediaId, fixedNow, fixedNow, transferId);
    // Publishing follows completion of the agent's upload, never a live lease.
    built.database
      .prepare(
        `UPDATE edge_agent_tasks SET state='completed', completed_at=?
         WHERE kind='upload' AND json_extract(payload_json, '$.edgeTransferId')=?`,
      )
      .run(fixedNow, transferId);
  }
  built.database
    .prepare(
      `UPDATE program_queue_items
       SET transfer_job_id = ?, media_id = ?, preparation_state = 'ready'
       WHERE id = ?`,
    )
    .run(transferId, mediaId, itemId);
  built.database
    .prepare(
      `INSERT INTO edge_cache_replicas(
         id, agent_id, catalog_version_id, transfer_job_id, media_id,
         state, pinned, generation, row_version, source_sha256,
         source_verified_at, protected_reason, created_at, updated_at, evicted_at
       ) VALUES (?, ?, ?, ?, ?, 'ready', 0, 1, 0, ?, ?, NULL, ?, ?, NULL)`,
    )
    .run(
      replicaId,
      item.agent_id,
      item.catalog_version_id,
      transferId,
      mediaId,
      item.sha256,
      fixedNow,
      fixedNow,
      fixedNow,
    );
  return { transferId, mediaId, replicaId };
}

function createBlockedTransferForItem(
  itemId: string,
  agentId: string,
  ownerId: string,
): string {
  const item = built.database
    .prepare(`SELECT catalog_version_id FROM program_queue_items WHERE id = ?`)
    .get(itemId) as { readonly catalog_version_id: string };
  const sha256 = (
    built.database
      .prepare("SELECT sha256 FROM edge_catalog_versions WHERE id = ?")
      .get(item.catalog_version_id) as { readonly sha256: string }
  ).sha256;
  const transferId = uuidv7();
  insertTransfer(
    transferId,
    agentId,
    item.catalog_version_id,
    ownerId,
    "blocked_storage",
    sha256,
    null,
  );
  built.database
    .prepare(
      `UPDATE program_queue_items
       SET transfer_job_id = ?, media_id = NULL, preparation_state = 'blocked'
       WHERE id = ?`,
    )
    .run(transferId, itemId);
  return transferId;
}

function insertTransfer(
  id: string,
  agentId: string,
  versionId: string,
  ownerId: string,
  state: "ready" | "blocked_storage",
  sha256: string,
  mediaId: string | null,
): void {
  built.database
    .prepare(
      `INSERT INTO edge_transfer_jobs(
         id, agent_id, catalog_version_id, owner_account_id, state, priority,
         declared_bytes, transferred_bytes, expected_sha256, upload_id,
         media_id, attempts, max_attempts, error_code, error_message,
         speed_bytes_per_second, last_progress_at, created_at, updated_at,
         ready_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, 1000, 4, ?, ?, NULL, ?, 0, 5,
                 NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    )
    .run(
      id,
      agentId,
      versionId,
      ownerId,
      state,
      state === "ready" ? 4 : 0,
      sha256,
      mediaId,
      fixedNow,
      fixedNow,
      state === "ready" ? fixedNow : null,
      state === "ready" ? fixedNow : null,
    );
}

function automaticProtectedItemIds(): Set<string> {
  return new Set(
    (
      built.database
        .prepare(
          `SELECT i.id FROM edge_cache_replicas r
           JOIN program_queue_items i ON i.transfer_job_id = r.transfer_job_id
           WHERE r.state = 'protected' AND r.protected_reason = 'program-window'`,
        )
        .all() as Array<{ readonly id: string }>
    ).map((row) => row.id),
  );
}

function replicaState(replicaId: string) {
  return built.database
    .prepare(
      `SELECT state, pinned, protected_reason
       FROM edge_cache_replicas WHERE id = ?`,
    )
    .get(replicaId);
}

function itemPreparation(queueId: string): string[] {
  return (
    built.database
      .prepare(
        `SELECT preparation_state FROM program_queue_items
         WHERE queue_id = ? ORDER BY position`,
      )
      .all(queueId) as Array<{ readonly preparation_state: string }>
  ).map((row) => row.preparation_state);
}

function itemPlayback(queueId: string): string[] {
  return (
    built.database
      .prepare(
        `SELECT playback_state FROM program_queue_items
         WHERE queue_id = ? ORDER BY position`,
      )
      .all(queueId) as Array<{ readonly playback_state: string }>
  ).map((row) => row.playback_state);
}

function count(table: "edge_transfer_jobs" | "edge_agent_tasks"): number {
  return (
    built.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      readonly count: number;
    }
  ).count;
}

function hostId(): string {
  return (
    built.database
      .prepare("SELECT id FROM accounts WHERE username_folded = 'host'")
      .get() as { readonly id: string }
  ).id;
}
