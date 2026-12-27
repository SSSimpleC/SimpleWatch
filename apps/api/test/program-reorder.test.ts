import { v7 as uuidv7 } from "uuid";
import { expect, it } from "vitest";

import { openDatabase } from "../src/database.js";
import { EdgeTaskService } from "../src/services/edge-task-service.js";
import { ProgramService } from "../src/services/program-service.js";

it("moves only adjacent active items across the 500-item boundary with revision protection", () => {
  const db = openDatabase({ databasePath: ":memory:" });
  try {
    const service = new ProgramService(db, new EdgeTaskService(db));
    const queue = uuidv7();
    db.prepare(
      `INSERT INTO program_queues(id, display_name, state, revision, created_at, updated_at)
       VALUES (?, 'Queue', 'active', 2, 1, 1)`,
    ).run(queue);
    const insert = db.prepare(
      `INSERT INTO program_queue_items(
         id, queue_id, display_name, position, preparation_state, playback_state, created_at, updated_at
       ) VALUES (?, ?, 'Episode', ?, 'pending', ?, 1, 1)`,
    );
    const ids = Array.from({ length: 501 }, () => uuidv7());
    ids.forEach((id, i) => insert.run(id, queue, i, "upcoming"));
    const removed = uuidv7();
    insert.run(removed, queue, ids.length, "removed");

    const last = ids[500]!;
    const up = { itemId: last, direction: "up" } as const;
    const moved = service.reorder(queue, 2, up);
    expect(moved.revision).toBe(3);
    expect(moved.items.map((item) => item.id)).toEqual([
      ...ids.slice(0, 499),
      last,
      ids[499],
    ]);
    expect(() => service.reorder(queue, 2, up)).toThrow("节目单版本已经变化");
    const restored = service.reorder(queue, 3, {
      itemId: last,
      direction: "down",
    });
    expect(restored.revision).toBe(4);
    expect(restored.items.map((item) => item.id)).toEqual(ids);
    expect(restored.items.map((item) => item.position)).toEqual(
      ids.map((_, i) => i),
    );
    expect(() => service.reorder(queue, 4, { ...up, itemId: removed })).toThrow(
      "节目单项目不存在",
    );
    expect(() => service.reorder(queue, 4, { ...up, itemId: ids[0]! })).toThrow(
      "队首",
    );
    expect(() =>
      service.reorder(queue, 4, { itemId: last, direction: "down" }),
    ).toThrow("队尾");
    const partial = ids.slice(0, 500);
    for (const order of [
      partial,
      [...partial, ids[0]!],
      [...partial, removed],
    ]) {
      expect(() => service.reorder(queue, 4, order)).toThrow("排序项目不完整");
    }
    expect(service.getActiveQueue()).toEqual(restored);
  } finally {
    db.close();
  }
});
