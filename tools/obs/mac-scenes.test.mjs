import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createMacScenes,
  extractDisplayUuid,
  serializeMacScenes,
} from "../../apps/web/src/obs-mac-scenes.ts";

const uuid = "FFC34A05-B7A0-40CF-8C82-9DE21C08CDFD";
const display = {
  id: "screen_capture",
  settings: { type: 0, display_uuid: uuid },
};
const output = "SimpleWatch-OBS-macOS.json";
function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), "obs-template-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    path: (name) => join(cwd, name),
    run: (...args) =>
      spawnSync(
        process.execPath,
        [join(import.meta.dirname, "mac-scenes.mjs"), ...args],
        { cwd, encoding: "utf8" },
      ),
  };
}

test("four isolated scenes reference one silent display and one initially muted app each", () => {
  const c = createMacScenes();
  assert.equal(c.version, 2);
  assert.equal(c.current_scene, "IINA 放映");
  assert.equal(c.current_program_scene, c.current_scene);
  assert.equal(c.current_transition, "直接切换");
  assert.equal(c.sources.length, 9);
  assert.equal(new Set(c.sources.map((s) => s.uuid)).size, 9);
  const [screen, ...rest] = c.sources;
  assert.equal(screen.id, "screen_capture");
  assert.equal(screen.muted, true);
  assert.equal(screen.mixers, 0);
  assert.equal(screen.monitoring_type, 0);
  assert.equal(screen.settings.display_uuid, undefined);
  const apps = rest.filter((s) => s.id === "sck_audio_capture");
  const scenes = rest.filter((s) => s.id === "scene");
  assert.deepEqual(
    apps.map((a) => a.settings.application),
    [
      "com.colliderli.iina",
      "org.videolan.vlc",
      "com.apple.Safari",
      "com.bilibili.bilibiliPC",
    ],
  );
  assert.deepEqual(
    c.scene_order,
    scenes.map(({ name }) => ({ name })),
  );
  assert.equal(scenes.length, 4);
  for (const [i, scene] of scenes.entries()) {
    const app = apps[i];
    assert.equal(app.muted, true);
    assert.equal(app.mixers, 63);
    assert.equal(app.monitoring_type, 0);
    assert.equal(app.settings.type, 1);
    assert.deepEqual(
      scene.settings.items.map((s) => s.source_uuid),
      [screen.uuid, app.uuid],
    );
    assert.equal(scene.settings.items[0].bounds_type, 2);
    assert.deepEqual(scene.settings.items[0].bounds_rel, { x: 32 / 9, y: 2 });
    assert.equal(scene.private_settings.transition, "Cut");
  }
  assert.doesNotMatch(
    serializeMacScenes(),
    /DesktopAudioDevice|AuxAudioDevice|browser_source|edgemac|https?:/i,
  );
});

test("reject Edge and omit the voice application even if it is a valid preset", () => {
  assert.throws(() => createMacScenes({ initialApp: "edge" }));
  for (const voiceApp of [" Safari ", "com.apple.Safari"]) {
    const c = createMacScenes({ voiceApp, initialApp: "vlc" });
    assert.equal(c.current_scene, "VLC 放映");
    assert.equal(c.scene_order.length, 3);
    assert.doesNotMatch(JSON.stringify(c), /safari/i);
    assert.throws(() => createMacScenes({ voiceApp, initialApp: "safari" }));
  }
});

test("extract only a unique display capture, reject ambiguous sources and invalid IDs", () => {
  assert.equal(extractDisplayUuid({ sources: [display] }), uuid);
  for (const sources of [
    [],
    [display, display],
    [{ ...display, versioned_id: "browser_source" }],
    [{ ...display, settings: { ...display.settings, type: 2 } }],
  ]) {
    assert.throws(() => extractDisplayUuid({ sources }));
  }
  for (const displayUuid of [
    "",
    null,
    "https://fake.invalid/",
    "00000000-0000-0000-0000-000000000000",
    uuid + "\n",
  ]) {
    assert.throws(() => createMacScenes({ displayUuid }));
  }
});

test("CLI preserves only display UUID; refuses overwrite and unsafe directories", (t) => {
  const { run, path } = sandbox(t);
  const secret = "synthetic-private-value";
  const input = secret + ".json";
  writeFileSync(
    path(input),
    JSON.stringify({
      token: secret,
      sources: [
        {
          id: "browser_source",
          settings: { url: "https://fake.invalid/" + secret },
        },
        {
          ...display,
          name: secret,
          settings: { ...display.settings, url: secret },
        },
      ],
    }),
  );
  const r = run("--from-screen", input, "--initial-app", "vlc");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(![r.stdout, r.stderr].join("").includes(secret));
  const original = readFileSync(path(output), "utf8");
  assert.equal(
    original,
    serializeMacScenes({ displayUuid: uuid, initialApp: "vlc" }),
  );
  assert.equal(run("--check", output).status, 0);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(path(output), "utf8"), original);
  mkdirSync(path("obs-studio"));
  symlinkSync(path("obs-studio"), path("alias"));
  assert.equal(run("--output", "alias/test.json").status, 1);
  assert.ok(!existsSync(path("obs-studio/test.json")));
  writeFileSync(path(input), secret);
  const bad = run("--from-screen", input, "--output", "bad.json");
  assert.equal(bad.status, 1);
  assert.ok(![bad.stdout, bad.stderr].join("").includes(secret));
  assert.ok(!existsSync(path("bad.json")));
});

test("check rejects altered or extra sources, duplicate keys and voice collisions", (t) => {
  const { run, path } = sandbox(t);
  assert.equal(run().status, 0);
  const template = readFileSync(path(output), "utf8");
  assert.equal(template, serializeMacScenes());
  assert.equal(run("--check", output).status, 0);
  assert.equal(run("--check", output, "--voice-app", "safari").status, 1);
  for (const text of [
    template.replace('"type": 1', '"type": 0'),
    template.replace('"type": 1', '"type": 0, "type": 1'),
    template.replace('"mixers": 0', '"mixers": 63'),
    template.replace("com.colliderli.iina", "com.microsoft.edgemac"),
    template.replace('"sources": [', '"sources": [{"id":"browser_source"},'),
  ]) {
    writeFileSync(path("altered.json"), text);
    assert.equal(run("--check", "altered.json").status, 1);
  }
  assert.equal(
    run("--voice-app", "safari", "--output", "filtered.json").status,
    0,
  );
  assert.equal(
    run("--voice-app", "safari", "--check", "filtered.json").status,
    0,
  );
  assert.equal(
    run(
      "--voice-app",
      "safari",
      "--initial-app",
      "safari",
      "--output",
      "conflict.json",
    ).status,
    1,
  );
  assert.ok(!existsSync(path("conflict.json")));
});
