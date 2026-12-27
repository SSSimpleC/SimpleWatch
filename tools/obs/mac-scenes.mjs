import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  MAC_SCENE_PRESETS,
  extractDisplayUuid,
  serializeMacScenes,
} from "../../apps/web/src/obs-mac-scenes.ts";

const usage = `用法（Node 24）：
  node tools/obs/mac-scenes.mjs [--output 文件.json] [--from-screen 已导出的场景集合.json]
      [--voice-app edge|safari] [--initial-app iina|vlc|safari|bilibili]
  node tools/obs/mac-scenes.mjs --check 文件.json [--voice-app edge|safari]

默认生成 SimpleWatch-OBS-macOS.json，不覆盖旧文件。只接受本工具的原始模板做检查，
不检查 OBS 运行状态或重新导出的集合。使用 Safari 通话时，生成和检查均指定 --voice-app safari。
--from-screen 仅提取唯一显示器 UUID；不提供时，导入后在整屏画面属性中选择显示器。`;

const instructions = `停播后，先打开要播放的应用，OBS「场景集合 → 导入场景集合」导入并切换。
选对放映场景，确认显示器、画幅及「直接切换」。整屏画面始终静音。
打开节目声属性确认「应用音频采集」和已启动的播放器；播放后只为它取消静音。
通话和节目分开用不同应用。开播前试录：只说话应静音，只播放应有声。
每次重启播放器或切换场景后重新确认。检查模板无法验证真实音频路由。`;

function safePath(path) {
  const absolute = resolve(path);
  const directory = realpathSync(dirname(absolute));
  if (
    extname(absolute).toLowerCase() !== ".json" ||
    directory.toLowerCase().split("/").includes("obs-studio")
  ) {
    throw new Error();
  }
  return join(directory, basename(absolute));
}

function readJson(path) {
  const target = safePath(realpathSync(safePath(path)));
  const stat = statSync(target);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error();
  const text = readFileSync(target, "utf8").replace(/^\uFEFF/, "");
  return { text, data: JSON.parse(text) };
}

// Exact comparison rejects duplicate JSON keys, extra sources, credentials and
// unexpected settings even when an ordinary JSON parser would ignore them.
function checkTemplate(text, data, voiceApp) {
  const initialApp = MAC_SCENE_PRESETS.find(
    ({ name }) => data.current_scene === name + " 放映",
  )?.id;
  if (!initialApp) throw new Error();
  const displayUuid = data.sources[0]?.settings?.display_uuid;
  const expected = serializeMacScenes({ initialApp, displayUuid, voiceApp });
  if (text.replaceAll("\r\n", "\n").trim() !== expected.trim())
    throw new Error();
}

function run() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      help: { type: "boolean", short: "h" },
      output: { type: "string" },
      check: { type: "string" },
      "voice-app": { type: "string" },
      "from-screen": { type: "string" },
      "initial-app": { type: "string" },
    },
  });
  if (values.help) return console.log(usage);
  if (
    tokens.length !== Object.keys(values).length ||
    Object.values(values).includes("")
  )
    throw new Error();
  const voiceApp = values["voice-app"]?.trim().toLowerCase() ?? "edge";
  if (
    !["edge", "safari", "com.microsoft.edgemac", "com.apple.safari"].includes(
      voiceApp,
    )
  )
    throw new Error();

  if (values.check !== undefined) {
    if (values.output || values["from-screen"] || values["initial-app"])
      throw new Error();
    const { text, data } = readJson(values.check);
    checkTemplate(text, data, voiceApp);
    console.log("原始模板检查通过。");
  } else {
    const output = safePath(values.output ?? "SimpleWatch-OBS-macOS.json");
    const displayUuid =
      values["from-screen"] === undefined
        ? undefined
        : extractDisplayUuid(readJson(values["from-screen"]).data);
    const text = serializeMacScenes({
      voiceApp,
      initialApp: values["initial-app"],
      displayUuid,
    });
    checkTemplate(text, JSON.parse(text), voiceApp);
    writeFileSync(output, text, { flag: "wx", mode: 0o600 });
    console.log(
      displayUuid
        ? "已生成独立模板，含显示器 UUID。"
        : "已生成独立模板，导入后请先选择显示器。",
    );
  }
  console.log(instructions);
}

try {
  run();
} catch (error) {
  // Never echo user-controlled paths, JSON excerpts or Node's diagnostic arguments.
  console.error(
    error?.code === "EEXIST"
      ? "目标已存在，未覆盖。请用 --output 指定新文件。"
      : "未通过检查。请核对参数、文件位置、原始模板和通话应用。提取显示器时须有唯一且有效的显示器采集源。详见 --help。",
  );
  process.exitCode = 1;
}
