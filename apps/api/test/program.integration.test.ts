import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  programQueueSchema,
  roomCommandRequestSchema,
  type ActivateProgramQueueItemCommand,
  type RoomCommandRequest,
} from "@simplewatch/contracts";
import { v7 as uuidv7 } from "uuid";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildApp, type BuiltApp } from "../src/app.js";

const origin = "https://watch.example.test";
let built: BuiltApp;
let root: string;
let currentNow = 1_750_000_000_000;

beforeEach(async () => {
  currentNow = 1_750_000_000_000;
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/program-test-"));
  built = await buildApp({
    databasePath: join(root, "simplewatch.sqlite3"),
    migrationsPath: resolve("migrations"),
    publicOrigin: origin,
    mediaRoot: join(root, "media"),
    uploadRoot: join(root, "uploads"),
    inboxRoot: join(root, "inbox"),
    subtitleRoot: join(root, "subtitles"),
    trashRoot: join(root, "trash"),
    now: () => currentNow,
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

describe("program queue watch coverage", () => {
  it("lists new transfers as program choices without leaking bindings across media or after removal", async () => {
    const { first, second, sessionToken } = await setupEpisodes();
    const standalone = seedMedia("Special", 60_000);
    const insert = built.database.prepare(
      "INSERT INTO subtitles (id,media_id,storage_key,language,label,format,created_at) VALUES (?,?,?,'zh',?,'webvtt',?)",
    );
    for (const [id, n] of [
      [first.mediaId, 2],
      [second.mediaId, 3],
      [first.mediaId, 1],
    ] as const)
      insert.run(uuidv7(), id, "key-" + n, "track-" + n, n);
    const read = async () => {
      const res = await built.app.inject({
        method: "GET",
        url: "/api/v1/media",
        headers: { cookie: "__Host-sw_session=" + sessionToken },
      });
      expect(res.statusCode).toBe(200);
      const rows = res.json<
        Array<{
          id: string;
          inActiveProgram: boolean;
          subtitles: Array<{ label: string }>;
        }>
      >();
      return new Map(rows.map((row) => [row.id, row]));
    };
    const rows = await read();
    expect(rows.get(first.mediaId)).toMatchObject({
      inActiveProgram: true,
      subtitles: [{ label: "track-1" }, { label: "track-2" }],
    });
    expect(rows.get(second.mediaId)).toMatchObject({
      inActiveProgram: true,
      subtitles: [{ label: "track-3" }],
    });
    expect(rows.get(standalone)).toMatchObject({
      inActiveProgram: false,
      subtitles: [],
    });
    expect(built.mediaService.getMedia(first.mediaId)).not.toHaveProperty(
      "inActiveProgram",
    );
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state='removed' WHERE id=?",
      )
      .run(first.programItemId);
    const after = await read();
    expect(after.get(first.mediaId)?.inActiveProgram).toBe(false);
    expect(after.get(second.mediaId)?.inActiveProgram).toBe(true);
  });

  it.each([
    ["confirm-complete", "manual"],
    ["continue-incomplete", "incomplete"],
    [undefined, "incomplete"],
    ["prompt", "automatic"],
  ] as const)(
    "settles a library transition once (%s)",
    async (decision, kind) => {
      const { first, open, coverage } = await setupEpisodes();
      const room = open();
      const mediaId = seedMedia("Intermission", 75000);
      const state = room.activate(first);
      for (const [seq, sec] of (kind === "automatic"
        ? [0, 30, 60, 90]
        : [0, 18]
      ).entries())
        room.record(first, seq, sec);
      const transition = (departureDecision: typeof decision) =>
        roomCommandRequestSchema.parse({
          commandId: uuidv7(),
          expectedRevision: state.revision,
          effectiveAtServerMs: currentNow,
          command: {
            kind: "select-vod",
            mediaId,
            playNow: true,
            ...(departureDecision && { departureDecision }),
          },
        });
      const original = coverage();
      if (kind !== "automatic") {
        expect(() =>
          built.roomService.applyCommand(room.identity, transition("prompt")),
        ).toThrow("当前影片观看不足");
        expect(built.roomService.getSnapshot(room.roomId).revision).toBe(
          state.revision,
        );
        expect(coverage()).toEqual(original);
        expect(built.programService.getActiveQueue()?.currentItemId).toBe(
          first.programItemId,
        );
      }
      const request = transition(decision);
      const next = built.roomService.applyCommand(room.identity, request);
      expect(next.media?.id).toBe(mediaId);
      expect(next.transport?.state).toBe("playing");
      expect(coverage()).toMatchObject({
        historyId: original.historyId,
        completionKind: kind,
        resumePositionSec: kind === "incomplete" ? 18 : null,
      });
      expect(
        built.roomService.applyCommand(room.identity, request),
      ).toMatchObject({ revision: next.revision });
      expect(() =>
        built.roomService.applyCommand(
          room.identity,
          transition("confirm-complete"),
        ),
      ).toThrow("房间状态版本已变化");
      expect(built.programService.getActiveQueue()?.currentItemId).toBeNull();
    },
  );

  it("resumes in a new activation without bridging samples or losing a checkpoint on immediate close", async () => {
    const { first, second, open, coverage } = await setupEpisodes();
    const room = open();
    room.activate(first);
    room.record(first, 0, 0);
    room.record(first, 1, 20.125);
    expect(coverage().resumePositionSec).toBeNull();
    const keep = { departureDecision: "continue-incomplete" } as const;
    room.activate(second, keep);
    const source = coverage();
    expect(source.resumePositionSec).toBe(20.125);
    const resume = { resumeHistoryId: source.historyId };
    expect(() => room.activate(first, resume)).toThrow("当前影片观看不足");
    expect(
      room.activate(first, { ...resume, ...keep }).transport,
    ).toMatchObject({ state: "paused", positionSec: 20.125 });
    built.roomService.closeByHost(room.identity);
    const nextSource = coverage();
    expect(nextSource.historyId).not.toBe(source.historyId);
    expect(nextSource).toEqual({ ...source, historyId: nextSource.historyId });

    const next = open();
    expect(() => next.activate(first, resume)).toThrow("续播记录已变化");
    expect(
      next.activate(first, {
        resumeHistoryId: nextSource.historyId,
        playNow: true,
      }).transport,
    ).toMatchObject({ state: "playing", positionSec: 20.125 });
    expect(coverage().historyId).not.toBe(nextSource.historyId);
    next.record(first, 0, 30);
    expect(coverage().coveredMs).toBe(20_125);
    next.record(first, 1, 10);
    next.record(first, 2, 35);
    expect(coverage()).toMatchObject({
      coveredMs: 35_000,
      ranges: [{ startMs: 0, endMs: 35_000 }],
    });
    expect(
      built.database
        .prepare(
          `SELECT room_id, covered_ms, range_end_ms FROM program_play_history h
           JOIN program_watch_ranges r ON r.play_history_id = h.id
           WHERE h.program_item_id = ? ORDER BY h.activation_sequence`,
        )
        .all(first.programItemId),
    ).toEqual([
      { room_id: room.roomId, covered_ms: 20_125, range_end_ms: 20_125 },
      { room_id: room.roomId, covered_ms: 20_125, range_end_ms: 20_125 },
      { room_id: next.roomId, covered_ms: 35_000, range_end_ms: 35_000 },
    ]);
  });

  it("rejects stale checkpoints without departing and honors explicit replay", async () => {
    const { first, second, open, coverage } = await setupEpisodes();
    const room = open();
    const keep = { departureDecision: "continue-incomplete" } as const;
    room.activate(first);
    room.record(first, 0, 0);
    room.record(first, 1, 10);
    const current = room.activate(second, keep);
    const source = coverage();
    const resume = { ...keep, resumeHistoryId: source.historyId };
    const conflict = "续播记录已变化";
    expect(() =>
      room.activate(first, { ...keep, resumeHistoryId: coverage(1).historyId }),
    ).toThrow(conflict);
    const duration = built.database.prepare(
      "UPDATE media SET duration_ms = ? WHERE id = ?",
    );
    duration.run(99_000, first.mediaId);
    expect(coverage().resumePositionSec).toBeNull();
    expect(() => room.activate(first, resume)).toThrow(conflict);
    duration.run(100_000, first.mediaId);
    const replace = built.database.prepare(
      "UPDATE program_queue_items SET media_id = ? WHERE id = ?",
    );
    replace.run(second.mediaId, first.programItemId);
    expect(coverage().resumePositionSec).toBeNull();
    expect(() => room.activate(first, resume)).toThrow(conflict);
    replace.run(first.mediaId, first.programItemId);
    const prepare = built.database.prepare(
      "UPDATE program_queue_items SET preparation_state = ? WHERE id = ?",
    );
    prepare.run("evicted", first.programItemId);
    expect(coverage().resumePositionSec).toBeNull();
    expect(() => room.activate(first, resume)).toThrow(conflict);
    prepare.run("ready", first.programItemId);
    expect(coverage()).toEqual(source);
    expect(built.roomService.getSnapshot(room.roomId).revision).toBe(
      current.revision,
    );
    expect(built.programService.getActiveQueue()?.currentItemId).toBe(
      second.programItemId,
    );
    expect(() => room.activate(first, keep)).toThrow(conflict);
    expect(() =>
      room.activate(first, { ...resume, restartHistoryId: source.historyId }),
    ).toThrow(conflict);
    expect(() =>
      room.activate(first, {
        ...keep,
        restartHistoryId: coverage(1).historyId,
      }),
    ).toThrow(conflict);
    expect(
      room.activate(first, { ...keep, restartHistoryId: source.historyId })
        .transport?.positionSec,
    ).toBe(0);
    expect(coverage()).toMatchObject({ coveredMs: 0, ranges: [] });
    room.record(first, 0, 100);
    room.activate(second, keep);
    expect(coverage().resumePositionSec).toBeNull();
    expect(() => room.activate(first, resume)).toThrow(conflict);
    expect(() =>
      room.activate(first, { ...keep, resumeHistoryId: coverage().historyId }),
    ).toThrow(conflict);
    room.record(second, 0, 17);
    room.activate(first, { departureDecision: "confirm-complete" });
    expect(coverage(1)).toMatchObject({
      completionKind: "manual",
      resumePositionSec: null,
    });
  });

  it("starts a fresh viewing only when play restarts from the end", async () => {
    const { first, open, coverage } = await setupEpisodes();
    const room = open();
    const apply = (command: RoomCommandRequest["command"]) =>
      built.roomService.applyCommand(room.identity, {
        commandId: uuidv7(),
        expectedRevision: built.roomService.getSnapshot(room.roomId).revision,
        effectiveAtServerMs: currentNow,
        command,
      });
    room.activate(first);
    const original = coverage().historyId;
    for (const [seq, sec] of [0, 30, 60, 90, 100].entries())
      room.record(first, seq, sec);
    apply({ kind: "set-rate", rate: 1.25 });
    apply({ kind: "seek", positionSec: 100 });
    apply({ kind: "seek", positionSec: 0 });
    expect(coverage().historyId).toBe(original);
    apply({ kind: "seek", positionSec: 100 });
    const play = apply({ kind: "play" });
    expect(play.transport).toMatchObject({
      positionSec: 0,
      rate: 1.25,
      state: "playing",
    });
    expect(coverage().historyId).not.toBe(original);
    expect(coverage().coveredMs).toBe(0);
    room.record(first, 5, 0);
    built.roomService.closeByHost(room.identity, room.sample(first, 6, 13));
    expect(coverage()).toMatchObject({
      resumePositionSec: 13,
      coveredMs: 13000,
    });
    expect(
      built.database
        .prepare(
          "SELECT covered_ms,completion_kind FROM program_play_history WHERE id = ?",
        )
        .get(original),
    ).toEqual({ covered_ms: 100000, completion_kind: "automatic" });
  });

  it("settles final progress on close but discards a stale revision after reactivation", async () => {
    const { first, second, open, coverage } = await setupEpisodes();
    const room = open();
    room.activate(first);
    room.record(first, 0, 0);
    const finalProgress = room.sample(first, 1, 12);
    built.roomService.closeByHost(room.identity, finalProgress);
    expect(coverage()).toMatchObject({
      coveredMs: 12_000,
      resumePositionSec: 12,
    });

    const next = open();
    next.activate(first, { resumeHistoryId: coverage().historyId });
    const stale = next.sample(first, 2, 24);
    const keep = { departureDecision: "continue-incomplete" } as const;
    next.activate(second, keep);
    next.activate(first, { ...keep, restartHistoryId: coverage().historyId });
    next.record(first, 0, 0);
    next.record(first, 1, 8);
    built.roomService.closeByHost(next.identity, stale);
    expect(coverage()).toMatchObject({
      completionKind: "incomplete",
      coveredMs: 8000,
      resumePositionSec: 8,
    });
  });

  it("replays a legacy orphan in the next room without detaching that new activation", async () => {
    const { sessionToken } = await built.authService.login(
      "Host",
      "host-test-password-24-characters",
      "127.0.0.1",
    );
    const account = built.authService.authenticate(sessionToken);
    const queue = built.programService.getOrCreateActiveQueue(
      account.account_id,
    );
    const media = seedMedia("Episode 01", 100_000);
    const item = seedQueueItem(queue.id, media, "Episode 01", 0);
    const open = () => {
      const { roomId } = built.roomService.createAccountRoom(account);
      const identity = built.roomService.authenticate(sessionToken, roomId);
      const activate = (playNow = false) =>
        built.roomService.applyCommand(identity, {
          commandId: uuidv7(),
          expectedRevision: built.roomService.getSnapshot(roomId).revision,
          effectiveAtServerMs: currentNow,
          command: {
            kind: "activate-queue-item",
            programQueueId: queue.id,
            programItemId: item,
            playNow,
          },
        });
      return { roomId, identity, activate };
    };
    const old = open();
    const snapshot = old.activate();
    expect(snapshot.transport?.state).toBe("paused");
    record(old.roomId, snapshot.revision, queue.id, item, media, 1, 0, true, 0);
    record(
      old.roomId,
      snapshot.revision,
      queue.id,
      item,
      media,
      2,
      90,
      true,
      90_000,
    );
    built.roomService.closeByHost(old.identity);
    expect(built.programService.getActiveQueue()?.items[0]).toMatchObject({
      playbackState: "completed",
      watchCoverage: { completionKind: "automatic" },
    });

    // Recreate the old release's orphan: a closed room and a dangling history.
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state = 'current' WHERE id = ?",
      )
      .run(item);
    built.database
      .prepare(
        "UPDATE program_play_history SET departed_at = NULL, completed_at = NULL, completion_kind = NULL WHERE room_id = ?",
      )
      .run(old.roomId);
    const next = open();
    expect(next.activate(true).transport?.state).toBe("playing");
    expect(() => next.activate()).toThrow("已经是当前节目");
    built.database
      .prepare(
        "UPDATE room_state SET current_program_item_id = ?, program_queue_id = ? WHERE room_id = ?",
      )
      .run(item, queue.id, old.roomId);
    expect(built.programService.reconcileRoomBindings()).toBe(1);
    expect(built.programService.reconcileRoomBindings()).toBe(0);
    expect(
      built.database
        .prepare(
          "SELECT room_id, completion_kind FROM program_play_history ORDER BY activation_sequence",
        )
        .all(),
    ).toEqual([
      { room_id: old.roomId, completion_kind: "automatic" },
      { room_id: next.roomId, completion_kind: null },
    ]);
    expect(built.programService.getActiveQueue()?.currentItemId).toBe(item);
    built.roomService.closeByHost(next.identity);
    expect(built.programService.getActiveQueue()?.items[0]?.playbackState).toBe(
      "incomplete",
    );
    const last = open();
    built.database
      .prepare("UPDATE media SET trashed_at = ? WHERE id = ?")
      .run(currentNow, media);
    expect(() => last.activate()).toThrow("尚未准备完成");
    built.database
      .prepare("UPDATE media SET trashed_at = NULL WHERE id = ?")
      .run(media);
    built.database
      .prepare(
        "UPDATE program_queue_items SET playback_state = 'removed' WHERE id = ?",
      )
      .run(item);
    expect(() => last.activate()).toThrow("节目单项目不存在");
  });

  it.each(["resume", "detached", "departed", "leave", "logout"] as const)(
    "protects the original activation when switching through live (%s)",
    async (scenario) => {
      const login = await built.authService.login(
        "Host",
        "host-test-password-24-characters",
        "127.0.0.1",
      );
      const account = built.authService.authenticate(login.sessionToken);
      const { roomId } = built.roomService.createAccountRoom(account);
      const identity = built.roomService.authenticate(
        login.sessionToken,
        roomId,
      );
      const queue = built.programService.getOrCreateActiveQueue(
        account.account_id,
      );
      const mediaId = seedMedia("Episode", 100_000);
      const item = seedQueueItem(queue.id, mediaId, "Episode", 0);
      const apply = (command: RoomCommandRequest["command"]) =>
        built.roomService.applyCommand(identity, {
          commandId: uuidv7(),
          expectedRevision: built.roomService.getSnapshot(roomId).revision,
          effectiveAtServerMs: currentNow,
          command,
        });
      const binding = () =>
        built.database
          .prepare(
            "SELECT program_queue_id, current_program_item_id FROM room_state WHERE room_id = ?",
          )
          .get(roomId);
      const detached = {
        program_queue_id: null,
        current_program_item_id: null,
      };
      const first = apply({
        kind: "activate-queue-item",
        programQueueId: queue.id,
        programItemId: item,
      });
      record(roomId, first.revision, queue.id, item, mediaId, 1, 0, true, 0);
      record(roomId, first.revision, queue.id, item, mediaId, 2, 5, true, 5000);
      apply({ kind: "seek", positionSec: 30 });
      expect(() => apply({ kind: "leave-live" })).toThrow("当前不是直播模式");
      const live = apply({ kind: "select-live" });
      expect(live.transport).not.toHaveProperty("resumeHistoryId");
      expect(binding()).toEqual(detached);
      expect(built.programService.reconcileRoomBindings()).toBe(0);
      if (scenario === "leave" || scenario === "logout") {
        if (scenario === "logout") {
          built.roomService.releaseAccountSession(account);
          built.roomService.getAccountRoomState(account);
        } else apply({ kind: "leave-live" });
        const idle = built.roomService.getSnapshot(roomId);
        expect(idle).toMatchObject({
          mode: "idle",
          media: null,
          transport: null,
        });
        expect(binding()).toEqual(detached);
        expect(() => apply({ kind: "restore-vod" })).toThrow("没有可恢复");
        expect(built.programService.getActiveQueue()?.items[0]).toMatchObject({
          playbackState: "incomplete",
          watchCoverage: { coveredMs: 5000 },
        });
        expect(
          apply({
            kind: "activate-queue-item",
            programQueueId: queue.id,
            programItemId: item,
            restartHistoryId:
              built.programService.getActiveQueue()?.items[0]?.watchCoverage
                ?.historyId,
          }).transport?.state,
        ).toBe("paused");
        return;
      }
      if (scenario === "detached")
        built.database
          .prepare("UPDATE program_play_history SET room_id = NULL")
          .run();
      if (scenario === "departed")
        built.database
          .prepare("UPDATE program_play_history SET departed_at = ?")
          .run(currentNow);
      const restored = apply({ kind: "restore-vod" });
      expect(restored.transport).toMatchObject({
        state: "paused",
        positionSec: 30,
      });
      if (scenario !== "resume") {
        expect(binding()).toEqual(detached);
        return;
      }
      record(
        roomId,
        restored.revision,
        queue.id,
        item,
        mediaId,
        3,
        30,
        true,
        60000,
      );
      record(
        roomId,
        restored.revision,
        queue.id,
        item,
        mediaId,
        4,
        32,
        false,
        62000,
      );
      expect(
        built.programService.getActiveQueue()?.items[0]?.watchCoverage
          ?.coveredMs,
      ).toBe(7000);
      apply({ kind: "select-vod", mediaId });
      apply({ kind: "select-live" });
      apply({ kind: "restore-vod" });
      expect(binding()).toEqual(detached);
    },
  );

  it("excludes seeks, requires a decision below 90%, and auto-completes at 90%", async () => {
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
    const queue = built.programService.getOrCreateActiveQueue(
      account.account_id,
    );
    const firstMedia = seedMedia("Episode 01", 100_000);
    const secondMedia = seedMedia("Episode 02", 100_000);
    const firstItem = seedQueueItem(queue.id, firstMedia, "Episode 01", 0);
    const secondItem = seedQueueItem(queue.id, secondMedia, "Episode 02", 1);

    let snapshot = built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: 0,
      effectiveAtServerMs: currentNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: queue.id,
        programItemId: firstItem,
      },
    });
    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      firstItem,
      firstMedia,
      1,
      0,
      true,
      0,
    );
    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      firstItem,
      firstMedia,
      2,
      10,
      true,
      10_000,
    );
    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      firstItem,
      firstMedia,
      3,
      80,
      true,
      15_000,
    );
    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      firstItem,
      firstMedia,
      4,
      85,
      true,
      20_000,
    );
    expect(
      built.programService.getActiveQueue()?.items[0]?.watchCoverage,
    ).toMatchObject({
      coveredMs: 15_000,
      coveredRatio: 0.15,
    });

    expect(() =>
      built.roomService.applyCommand(identity, {
        commandId: uuidv7(),
        expectedRevision: snapshot.revision,
        effectiveAtServerMs: currentNow + 750,
        command: {
          kind: "activate-queue-item",
          programQueueId: queue.id,
          programItemId: secondItem,
        },
      }),
    ).toThrow("当前影片观看不足 90%");
    snapshot = built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: snapshot.revision,
      effectiveAtServerMs: currentNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: queue.id,
        programItemId: secondItem,
        departureDecision: "continue-incomplete",
      },
    });
    expect(built.programService.getActiveQueue()?.items[0]).toMatchObject({
      playbackState: "incomplete",
      watchCoverage: { completionKind: "incomplete" },
    });

    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      secondItem,
      secondMedia,
      1,
      0,
      true,
      0,
    );
    record(
      room.roomId,
      snapshot.revision,
      queue.id,
      secondItem,
      secondMedia,
      2,
      95,
      true,
      95_000,
    );
    snapshot = built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: snapshot.revision,
      effectiveAtServerMs: currentNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: queue.id,
        programItemId: firstItem,
        restartHistoryId:
          built.programService.getActiveQueue()?.items[0]?.watchCoverage
            ?.historyId,
      },
    });
    expect(snapshot.media?.id).toBe(firstMedia);
    expect(built.programService.getActiveQueue()?.items[1]).toMatchObject({
      playbackState: "completed",
      watchCoverage: {
        coveredRatio: 0.95,
        completionKind: "automatic",
        resumePositionSec: null,
      },
    });
  });

  it("detaches a stale program binding left by a legacy room media switch", async () => {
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
    const queue = built.programService.getOrCreateActiveQueue(
      account.account_id,
    );
    const firstMedia = seedMedia("Episode 01", 100_000);
    const legacyMedia = seedMedia("Legacy selection", 100_000);
    const firstItem = seedQueueItem(queue.id, firstMedia, "Episode 01", 0);
    built.roomService.applyCommand(identity, {
      commandId: uuidv7(),
      expectedRevision: 0,
      effectiveAtServerMs: currentNow + 750,
      command: {
        kind: "activate-queue-item",
        programQueueId: queue.id,
        programItemId: firstItem,
      },
    });

    built.database
      .prepare("UPDATE room_state SET media_id = ? WHERE room_id = ?")
      .run(legacyMedia, room.roomId);
    expect(built.programService.reconcileRoomBindings()).toBe(1);

    expect(
      built.database
        .prepare(
          `SELECT program_queue_id, current_program_item_id, media_id
           FROM room_state WHERE room_id = ?`,
        )
        .get(room.roomId),
    ).toEqual({
      program_queue_id: null,
      current_program_item_id: null,
      media_id: legacyMedia,
    });
    expect(built.programService.getActiveQueue()?.items[0]).toMatchObject({
      playbackState: "incomplete",
      watchCoverage: { completionKind: "incomplete" },
    });
  });
});

async function setupEpisodes() {
  const { sessionToken } = await built.authService.login(
    "Host",
    "host-test-password-24-characters",
    "127.0.0.1",
  );
  const account = built.authService.authenticate(sessionToken);
  const queue = built.programService.getOrCreateActiveQueue(account.account_id);
  const episode = (position: number) => {
    const title = `Episode ${position + 1}`;
    const mediaId = seedMedia(title, 100_000);
    const programItemId = seedQueueItem(queue.id, mediaId, title, position);
    return { programQueueId: queue.id, programItemId, mediaId };
  };
  const first = episode(0);
  const second = episode(1);
  const open = () => {
    const { roomId } = built.roomService.createAccountRoom(account);
    const identity = built.roomService.authenticate(sessionToken, roomId);
    const activate = (
      { programItemId }: typeof first,
      options: Pick<
        ActivateProgramQueueItemCommand,
        "resumeHistoryId" | "restartHistoryId" | "departureDecision" | "playNow"
      > = {},
    ) =>
      built.roomService.applyCommand(
        identity,
        roomCommandRequestSchema.parse({
          commandId: uuidv7(),
          expectedRevision: built.roomService.getSnapshot(roomId).revision,
          effectiveAtServerMs: currentNow,
          command: {
            kind: "activate-queue-item",
            programQueueId: queue.id,
            programItemId,
            ...options,
          },
        }),
      );
    const sample = (
      item: typeof first,
      sequence: number,
      positionSec: number,
    ) => ({
      ...item,
      roomRevision: built.roomService.getSnapshot(roomId).revision,
      sequence,
      positionSec,
      playing: true,
      rate: 1,
      sampledAtClientMs: sequence * 30_000,
    });
    const record = (...args: Parameters<typeof sample>) =>
      built.programService.recordProgress(roomId, sample(...args));
    return { roomId, identity, activate, sample, record };
  };
  const coverage = (index = 0) => {
    const active = programQueueSchema.parse(
      built.programService.getActiveQueue(),
    );
    return active.items[index]!.watchCoverage!;
  };
  return { first, second, open, coverage, sessionToken };
}

function seedMedia(displayName: string, durationMs: number): string {
  const id = uuidv7();
  built.database
    .prepare(
      `INSERT INTO media(
         id, storage_key, display_name, state, bytes, sha256, mime,
         probe_json, duration_ms, created_at, trashed_at
       ) VALUES (?, ?, ?, 'published', 4, ?, 'video/mp4', '{}', ?, ?, NULL)`,
    )
    .run(
      id,
      `storage-${id}`,
      displayName,
      "a".repeat(64),
      durationMs,
      currentNow,
    );
  return id;
}

function seedQueueItem(
  queueId: string,
  mediaId: string,
  displayName: string,
  position: number,
): string {
  const id = uuidv7();
  built.database
    .prepare(
      `INSERT INTO program_queue_items(
         id, queue_id, catalog_version_id, transfer_job_id, media_id,
         display_name, position, preparation_state, playback_state,
         pinned, created_at, updated_at, activated_at, finished_at
       ) VALUES (?, ?, NULL, NULL, ?, ?, ?, 'ready', 'upcoming',
                 0, ?, ?, NULL, NULL)`,
    )
    .run(id, queueId, mediaId, displayName, position, currentNow, currentNow);
  return id;
}

function record(
  roomId: string,
  roomRevision: number,
  programQueueId: string,
  programItemId: string,
  mediaId: string,
  sequence: number,
  positionSec: number,
  playing: boolean,
  sampledAtClientMs: number,
): void {
  built.programService.recordProgress(roomId, {
    roomRevision,
    programQueueId,
    programItemId,
    mediaId,
    sequence,
    positionSec,
    playing,
    rate: 1,
    sampledAtClientMs,
  });
}
