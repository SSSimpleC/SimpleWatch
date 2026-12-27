// OBS Studio 33.0.3 · mac-capture. No filesystem, browser, or account access.
export const MAC_SCENE_PRESETS = [
  { id: "iina", name: "IINA", bundleId: "com.colliderli.iina" },
  { id: "vlc", name: "VLC", bundleId: "org.videolan.vlc" },
  { id: "safari", name: "Safari", bundleId: "com.apple.Safari" },
  { id: "bilibili", name: "哔哩哔哩", bundleId: "com.bilibili.bilibiliPC" },
] as const;
export type MacSceneApp = (typeof MAC_SCENE_PRESETS)[number]["id"];
export interface MacSceneOptions {
  displayUuid?: string;
  voiceApp?: string;
  initialApp?: MacSceneApp;
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function checkedUuid(value: unknown) {
  if (
    typeof value !== "string" ||
    !uuidPattern.test(value) ||
    !/[1-9a-f]/i.test(value)
  ) {
    throw new Error("未找到有效的显示器 UUID，请手动选择显示器。");
  }
  return value;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// An existing scene collection may contain credentials, URLs, file paths and plugins.
// Never spread a source or its settings into the new collection, even on the client.
export function extractDisplayUuid(collection: unknown) {
  if (!record(collection) || !Array.isArray(collection.sources)) {
    throw new Error("请选择 OBS 导出的场景集合 JSON。");
  }
  const sources: unknown[] = collection.sources;
  const screens = sources
    .filter(record)
    .filter(
      (s) => s.id === "screen_capture" || s.versioned_id === "screen_capture",
    );
  const screen = screens[0];
  if (
    screens.length !== 1 ||
    !screen ||
    screen.id !== "screen_capture" ||
    (screen.versioned_id !== undefined && screen.versioned_id !== screen.id) ||
    !record(screen.settings) ||
    (screen.settings.type !== undefined && screen.settings.type !== 0)
  ) {
    throw new Error(
      "场景集合须有且仅有一个显示器采集源，且不能是窗口或应用采集。",
    );
  }
  return checkedUuid(screen.settings.display_uuid);
}

export function macScenePresetsForVoice(voiceApp = "edge") {
  const voice = voiceApp.trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(voice)) throw new Error("通话应用标识无效。");
  return MAC_SCENE_PRESETS.filter(
    ({ id, bundleId }) => id !== voice && bundleId.toLowerCase() !== voice,
  );
}

// IDs are local to this standalone collection; keep them stable for offline verification.
function sourceUuid(index: number) {
  return "bd1abe35-83fc-456e-a408-26a111e29ab" + index.toString(16);
}

export function createMacScenes({
  displayUuid,
  voiceApp,
  initialApp,
}: MacSceneOptions = {}) {
  const presets = macScenePresetsForVoice(voiceApp);
  const start = presets.find(({ id }) => id === (initialApp ?? presets[0]?.id));
  if (!start) throw new Error("请选择预设中的播放器，且不能与通话应用相同。");

  const screen = {
    name: "整屏画面 · 保持静音",
    id: "screen_capture",
    versioned_id: "screen_capture",
    uuid: sourceUuid(0),
    settings: {
      type: 0,
      hide_obs: true,
      show_cursor: true,
      ...(displayUuid === undefined
        ? {}
        : { display_uuid: checkedUuid(displayUuid) }),
    },
    muted: true,
    mixers: 0,
    monitoring_type: 0,
  };
  const sound = presets.map(({ name, bundleId }, i) => ({
    name: `节目声 · ${name}（播放后取消静音）`,
    id: "sck_audio_capture",
    versioned_id: "sck_audio_capture",
    uuid: sourceUuid(i + 1),
    // Missing type defaults to *desktop* audio. Never accept a raw source from the user.
    settings: { type: 1, application: bundleId },
    muted: true,
    mixers: 63,
    monitoring_type: 0,
  }));
  const scenes = sound.map((audio, i) => ({
    name: `${presets[i]?.name} 放映`,
    id: "scene",
    versioned_id: "scene",
    uuid: sourceUuid(i + 5),
    // Built-in cut is resolved by localized display name. English scene override
    // complements the Chinese collection default; verify Cut in other locales.
    private_settings: { transition: "Cut" },
    settings: {
      id_counter: 2,
      items: [
        {
          id: 1,
          name: screen.name,
          source_uuid: screen.uuid,
          visible: true,
          align: 0,
          pos: { x: 960, y: 540 },
          scale: { x: 1, y: 1 },
          pos_rel: { x: 0, y: 0 },
          scale_rel: { x: 1, y: 1 },
          scale_ref: { x: 1920, y: 1080 },
          // OBS relative sizes use two units per canvas height. SCALE_INNER = 2.
          bounds_type: 2,
          bounds_align: 0,
          bounds: { x: 1920, y: 1080 },
          bounds_rel: { x: 32 / 9, y: 2 },
        },
        {
          id: 2,
          name: audio.name,
          source_uuid: audio.uuid,
          visible: true,
          pos: { x: 0, y: 0 },
          scale: { x: 1, y: 1 },
        },
      ],
    },
  }));

  return {
    name: "SimpleWatch · 独立放映",
    version: 2,
    current_scene: `${start.name} 放映`,
    current_program_scene: `${start.name} 放映`,
    current_transition: "直接切换",
    scene_order: scenes.map(({ name }) => ({ name })),
    sources: [screen, ...sound, ...scenes],
  };
}

export function serializeMacScenes(options: MacSceneOptions = {}) {
  return JSON.stringify(createMacScenes(options), null, 2) + "\n";
}
