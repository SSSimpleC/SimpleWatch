import { v7 as uuidv7 } from "uuid";
import { expect, it } from "vitest";

import { openDatabase } from "../src/database.js";
import { EdgeAuthService } from "../src/services/edge-auth-service.js";
import { EdgeTaskService } from "../src/services/edge-task-service.js";
import { ProgramService } from "../src/services/program-service.js";

it("releases a retained episode and immediately prefetches only the next episode", () => {
  const db = openDatabase({ databasePath: ":memory:" });
  try {
    const service = new ProgramService(db, new EdgeTaskService(db));
    const owner = uuidv7();
    db.prepare(
      `INSERT INTO accounts(id, username, username_folded, role, password_hash,
       created_at, password_changed_at) VALUES (?, 'Host', 'host', 'host', 'test', 1, 1)`,
    ).run(owner);
    const { agentId } = new EdgeAuthService(db).enroll({
      displayName: "Home",
      softwareVersion: "0.1.0",
    });
    const versions = Array.from({ length: 5 }, (_, index) => {
      const item = uuidv7();
      const version = uuidv7();
      const name = `episode-${index}.mp4`;
      db.prepare(
        `INSERT INTO edge_catalog_items(
         id, agent_id, local_id, relative_path, display_name, source_state,
         first_seen_at, last_seen_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'present', 1, 1, 1, 1)`,
      ).run(item, agentId, name, name, name);
      db.prepare(
        `INSERT INTO edge_catalog_versions(
         id, catalog_item_id, version_number, bytes, mtime_ms, sha256,
         source_state, first_seen_at, last_verified_at, created_at
       ) VALUES (?, ?, 1, 4, 1, ?, 'present', 1, 1, 1)`,
      ).run(version, item, String(index).padStart(64, "0"));
      db.prepare(
        "UPDATE edge_catalog_items SET current_version_id = ? WHERE id = ?",
      ).run(version, item);
      return version;
    });
    const queue = service.addItems(owner, 0, versions.slice(0, 4));
    const [first, second, third, fourth] = queue.items;
    db.prepare(
      `UPDATE program_queue_items SET preparation_state = 'ready',
         playback_state = CASE position WHEN 0 THEN 'incomplete' ELSE 'current' END
       WHERE position < 2`,
    ).run();
    const next = service.removeItem(queue.id, first!.id, queue.revision);
    expect(next.revision).toBe(queue.revision + 1);
    expect(next.currentItemId).toBe(second!.id);
    expect(
      next.items.map((i) => [i.id, i.position, i.preparationState]),
    ).toEqual([
      [second!.id, 0, "ready"],
      [third!.id, 1, "queued"],
      [fourth!.id, 2, "pending"],
    ]);
    expect(
      db
        .prepare("SELECT playback_state FROM program_queue_items WHERE id = ?")
        .get(first!.id),
    ).toEqual({ playback_state: "removed" });
    const appended = service.addItems(owner, next.revision, versions.slice(4));
    expect(appended.items.map((i) => i.position)).toEqual([0, 1, 2, 3]);
    const final = service.removeItem(queue.id, third!.id, appended.revision);
    expect(final.items.map((i) => i.position)).toEqual([0, 1, 2]);
    expect(final.items[1]?.preparationState).toBe("queued");
    const order = [second!.id, final.items[2]!.id, fourth!.id];
    const reordered = service.reorder(queue.id, final.revision, order);
    expect(reordered.items.map((i) => i.id)).toEqual(order);
    expect(reordered.items.map((i) => i.position)).toEqual([0, 1, 2]);
    expect(() =>
      service.removeItem(queue.id, second!.id, reordered.revision),
    ).toThrow("正在放映的项目不能移除");
  } finally {
    db.close();
  }
});
