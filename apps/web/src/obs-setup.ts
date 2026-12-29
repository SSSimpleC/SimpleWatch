import {
  obsEncoder,
  obsHardware,
  type ObsCodec,
  type ObsHardwareId,
  type ObsSetting,
} from "./obs-hardware.js";
import { buildObsProfileZip } from "./obs-profile-archive.js";

export const obsPresets = {
  balanced: {
    label: "均衡",
    width: 1920,
    height: 1080,
    rate: 5500,
    use: "电影、课程和日常放映",
  },
  detail: {
    label: "高画质",
    width: 1920,
    height: 1080,
    rate: 8000,
    use: "上行充足时保留更多细节",
  },
  motion: {
    label: "高运动",
    width: 1600,
    height: 900,
    rate: 4800,
    use: "缩小画面，给快速运动留出码率",
  },
  lite: {
    label: "低码率",
    width: 1280,
    height: 720,
    rate: 3200,
    use: "上行不稳或观众频繁缓冲",
  },
} as const;

export type ObsPresetId = keyof typeof obsPresets;
export interface ObsChoice {
  hardware: ObsHardwareId;
  /** Existing v1 preferences without a codec use H.264. */
  codec?: ObsCodec;
  preset: ObsPresetId;
  fps: 30 | 60;
  rate: number;
}
export const obsRateRange = { min: 1500, max: 12000, step: 50 };
export const obsChoiceKey = "simplewatch.obs-setup.v1";
const hardwareCodes: Record<ObsHardwareId, string> = {
  apple: "AppleVT",
  nvidia: "NVENC",
  intel: "QSV",
  amd: "AMF",
  vaapi: "VAAPI",
};

export function validRate(rate: number) {
  return (
    Number.isInteger(rate) &&
    rate >= obsRateRange.min &&
    rate <= obsRateRange.max &&
    rate % obsRateRange.step === 0
  );
}
export function savedChoice(value: string | null, platform: string): ObsChoice {
  try {
    const parsed: unknown = JSON.parse(value ?? "null");
    if (
      parsed &&
      typeof parsed === "object" &&
      "hardware" in parsed &&
      "preset" in parsed &&
      "rate" in parsed &&
      typeof parsed.hardware === "string" &&
      Object.hasOwn(obsHardware, parsed.hardware) &&
      typeof parsed.preset === "string" &&
      Object.hasOwn(obsPresets, parsed.preset) &&
      typeof parsed.rate === "number" &&
      validRate(parsed.rate)
    )
      return {
        hardware: parsed.hardware as ObsHardwareId,
        ...("codec" in parsed && parsed.codec === "hevc"
          ? { codec: "hevc" }
          : {}),
        preset: parsed.preset as ObsPresetId,
        // Old records only stored a bitrate; don't treat a former hardcoded
        // 30 fps export as an explicit choice. Keep a deliberate 30 fps.
        fps: "fps" in parsed && parsed.fps === 30 ? 30 : 60,
        rate: parsed.rate,
      };
  } catch {
    /* Damaged preferences never prevent opening the room. */
  }
  return {
    hardware: /Mac|iPhone|iPad/i.test(platform)
      ? "apple"
      : /Linux/i.test(platform)
        ? "vaapi"
        : "nvidia",
    preset: "balanced",
    fps: 60,
    rate: obsPresets.balanced.rate,
  };
}

interface ObsRow extends ObsSetting {
  source?: "ini" | "encoder" | undefined;
  copy?: "address" | "token" | undefined;
  expected?: string | boolean | number | undefined;
}
export interface ObsStep {
  title: string;
  path: string;
  rows: ObsRow[];
  note: string;
}
export const bitrateText = (rate: number) => rate + " Kbps";

const ini = (
  label: string,
  key: string,
  expected: string | number | boolean,
  value = String(expected),
  note?: string,
): ObsRow => ({
  label,
  key,
  expected,
  value,
  source: "ini",
  ...(note ? { note } : {}),
});
export function setupSteps(choice: ObsChoice): ObsStep[] {
  const { width, height } = obsPresets[choice.preset];
  const hw = obsEncoder(choice.hardware, choice.codec);
  const options: Record<string, string | number | boolean> = {
    ...hw.options,
    bitrate: choice.rate,
  };
  return [
    {
      title: "直播地址",
      path: "设置 → 直播",
      rows: [
        { label: "服务", value: "WHIP" },
        { label: "服务器", value: "WHIP 地址", copy: "address" },
        { label: "Bearer 令牌", value: "推流密钥", copy: "token" },
        ini(
          "同播 → 总层数",
          "Stream1.WHIPSimulcastTotalLayers",
          1,
          "1",
          "若当前版本有此项",
        ),
      ],
      note: "令牌只粘贴密钥原文，不加 Bearer 前缀。不要分享填好令牌后导出的配置。",
    },
    {
      title: "视频",
      path: "设置 → 视频",
      rows: [
        ini("基础（画布）分辨率", "Video.BaseCX", 1920, "1920 × 1080"),
        ini(
          "输出 (缩放) 分辨率",
          "Video.OutputCX",
          width,
          width + " × " + height,
        ),
        ...(height === 1080
          ? []
          : [
              ini(
                "缩小算法",
                "Video.ScaleType",
                "bicubic",
                "双三次插值(锐化缩放, 16 个样本)",
              ),
            ]),
        ini(
          "常用帧率",
          "Video.FPSCommon",
          String(choice.fps),
          String(choice.fps),
          "左侧先选「常用帧率」",
        ),
      ],
      note:
        height === 1080
          ? "画布与输出相同，缩小算法不可选是正常的。"
          : "只在这里缩小画面。若没有对应分辨率，手动输入 " +
            width +
            "x" +
            height +
            "。",
    },

    {
      title: "声音",
      path: "设置 → 音频 → 常规",
      rows: [
        ini("采样率", "Audio.SampleRate", 48000, "48 kHz"),
        ini("声道", "Audio.ChannelSetup", "Stereo", "立体声"),
        {
          label: "全局音频设备 → 桌面音频",
          value: "全部禁用",
          note: "含桌面音频 2",
        },
        {
          label: "全局音频设备 → 麦克风/辅助音频",
          value: "全部禁用",
          note: "房间通话交给浏览器",
        },
      ],
      note: "设备和来源跟随场景集合，导入配置后仍需核对。仅让节目应用的声音进入音轨 1。",
    },
    {
      title: "输出",
      path: "设置 → 输出 → 直播",
      rows: [
        ini(
          "输出模式",
          "Output.Mode",
          "Advanced",
          "高级",
          "先切换，再点上方「直播」",
        ),
        ini("音轨", "AdvOut.TrackIndex", 1),
        ini("音频编码器", "AdvOut.AudioEncoder", "ffmpeg_opus", "FFmpeg Opus"),
        ini("视频编码器", "AdvOut.Encoder", hw.id, hw.name),
        ini("重新缩放输出", "AdvOut.RescaleFilter", 0, "已禁用"),
      ],
      note:
        choice.codec === "hevc"
          ? "若 WHIP 下没有这个硬件编码器，请切回 H.264 通用并重新配置。不要选软件编码器。"
          : "找不到对应硬件时，先核对系统和驱动。不要改用软件编码。",
    },
    {
      title: "编码器",
      path: "设置 → 输出 → 直播 → 编码器设置",
      rows: hw.fields.map((field) => ({
        ...field,
        source: "encoder",
        expected: options[field.key ?? ""],
        value: field.key === "bitrate" ? bitrateText(choice.rate) : field.value,
      })),
      note: hw.notice,
    },

    {
      title: "音轨 1",
      path: "设置 → 输出 → 音频 → 音轨 1",
      rows: [
        ini("音频码率", "AdvOut.Track1Bitrate", 192, "192 Kbps"),
        { label: "名称", value: "保留默认或原名称" },
      ],
      note: "这里是「输出」页顶部的「音频」，不是左侧的「音频」。音轨 2–6 和录制选项不需要改。",
    },
    {
      title: "高级",
      path: "设置 → 高级",
      rows: [
        ini(
          "视频 → 色彩格式",
          "Video.ColorFormat",
          "NV12",
          "NV12 (8 位, 4:2:0, 2 个平面)",
        ),
        ini("视频 → 色彩空间", "Video.ColorSpace", "709", "Rec. 709"),
        ini("视频 → 色彩范围", "Video.ColorRange", "Partial", "常规 (Limited)"),
        ini("直播延迟 → 启用", "Output.DelayEnable", false, "不勾选"),
      ],
      note:
        choice.codec === "hevc"
          ? "保持 SDR、8 位。点「应用」和「确定」，按提示重启。开始直播后请每位观众确认画面和声音；有人黑屏就停播，改用 H.264 重新推流。"
          : "其余设置保留默认。点「应用」和「确定」，按提示重启。检查画面、音轨 1 后，在 OBS 点「开始直播」，确认房间显示「正在直播」和「双声道」。",
    },
  ];
}

function values(choice: ObsChoice) {
  const codec: Record<string, unknown> = {};
  const config: Record<string, string> = {
    "Video.BaseCY": "1080",
    "Video.OutputCY": String(obsPresets[choice.preset].height),
    "Video.FPSType": "0",
    "Video.ScaleType": "bicubic",
    "AdvOut.ApplyServiceSettings": "true",
    "AdvOut.VodTrackEnabled": "false",
  };
  for (const { rows } of setupSteps(choice)) {
    for (const { key, source, expected } of rows) {
      if (!key || expected === undefined) continue;
      if (source === "ini") config[key] = String(expected);
      else if (source === "encoder") codec[key] = expected;
    }
  }
  return { config, codec };
}

export function profileFiles(choice: ObsChoice, suffix: string) {
  if (
    !validRate(choice.rate) ||
    (choice.fps !== 30 && choice.fps !== 60) ||
    !/^[0-9A-F]{6}$/.test(suffix)
  )
    throw new Error("OBS 配置参数无效");
  const { hardware, preset, rate } = choice;
  const name = [
    "SimpleWatch",
    hardwareCodes[hardware],
    ...(choice.codec === "hevc" ? ["H265"] : []),
    obsPresets[preset].height + "p" + choice.fps,
    rate,
    suffix,
  ].join("-");
  const { config, codec } = values(choice);
  const sections: Record<string, string[]> = { General: ["Name=" + name] };
  for (const [path, value] of Object.entries(config)) {
    const [section, key] = path.split(".");
    if (!section || !key) throw new Error("无效配置项");
    (sections[section] ??= []).push(key + "=" + value);
  }
  const ini =
    Object.entries(sections)
      .map(([section, lines]) => "[" + section + "]\r\n" + lines.join("\r\n"))
      .join("\r\n\r\n") + "\r\n";
  return {
    name,
    files: {
      "basic.ini": ini,
      "streamEncoder.json": JSON.stringify(codec, null, 2) + "\n",
      "service.json":
        JSON.stringify(
          {
            type: "whip_custom",
            settings: {
              service: "WHIP",
              server: "",
              bearer_token: "",
              use_auth: false,
              bwtest: false,
            },
          },
          null,
          2,
        ) + "\n",
    },
  };
}

export function downloadProfile(choice: ObsChoice) {
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(3)), (v) =>
    v.toString(16).padStart(2, "0"),
  )
    .join("")
    .toUpperCase();
  const { name, files } = profileFiles(choice, suffix);
  const url = URL.createObjectURL(
    new Blob([buildObsProfileZip(name, files)], { type: "application/zip" }),
  );
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = name + ".zip";
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return name;
}

// Only keep comparison outcomes. Never expose paths, stream credentials, or
// arbitrary user-provided values from local files in rendered text or storage.
export interface ObsMismatch {
  step: number;
  label: string;
  value: string;
  missing: boolean;
}
export function compareProfile(
  choice: ObsChoice,
  ini: string,
  encoder: string,
) {
  const known = new Map<string, string>();
  let section = "";
  for (const line of ini.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const name = line.trim().match(/^\[([A-Za-z0-9]+)\]$/);
    if (name) {
      section = name[1] ?? "";
      continue;
    }
    if (!section) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = section + "." + line.slice(0, eq).trim();
    if (known.has(key)) throw new Error("配置包含重复参数");
    known.set(key, line.slice(eq + 1).trim());
  }
  let codec: unknown;
  try {
    codec = JSON.parse(encoder.replace(/^\uFEFF/, ""));
  } catch {
    // Browser parsers may include fragments of the selected file in the error.
    throw new Error("配置格式不正确");
  }
  if (
    !known.has("Output.Mode") ||
    !codec ||
    typeof codec !== "object" ||
    Array.isArray(codec)
  )
    throw new Error("配置格式不正确");
  const issues: ObsMismatch[] = [];

  let matched = 0;
  const pairs: Record<string, [string, string]> = {
    "Video.BaseCX": ["Video.BaseCY", "1080"],
    "Video.OutputCX": [
      "Video.OutputCY",
      String(obsPresets[choice.preset].height),
    ],
    "Video.FPSCommon": ["Video.FPSType", "0"],
  };
  setupSteps(choice).forEach(({ rows }, step) => {
    for (const { label, value, expected, key, source } of rows) {
      if (!key || expected === undefined) continue;
      const actual: unknown =
        source === "ini"
          ? known.get(key)
          : Object.hasOwn(codec, key)
            ? (codec as Record<string, unknown>)[key]
            : undefined;
      const pair = pairs[key];
      const missing =
        actual === undefined || (pair !== undefined && !known.has(pair[0]));
      if (
        !missing &&
        (source === "ini"
          ? actual === String(expected)
          : actual === expected) &&
        (!pair || known.get(pair[0]) === pair[1])
      )
        matched++;
      else issues.push({ step, label, value, missing });
    }
  });
  if (
    choice.hardware === "intel" &&
    Object.hasOwn(codec, "bf") &&
    (codec as Record<string, unknown>).bf !== 0
  )
    issues.push({
      step: 4,
      label: "旧版 B 帧覆盖项",
      value: "请导入新配置",
      missing: false,
    });
  if (
    choice.hardware === "intel" &&
    (Object.hasOwn(codec, "async_depth") || Object.hasOwn(codec, "la_depth")) &&
    (codec as Record<string, unknown>).async_depth !== 1
  ) {
    // QSV migrates these legacy keys after loading the stream profile.
    issues.push({
      step: 4,
      label: "旧版延迟覆盖项",
      value: "请导入新配置，避免延迟被重置",
      missing: false,
    });
  }
  return { issues, matched };
}
export async function checkSelectedFiles(
  choice: ObsChoice,
  files: readonly File[],
) {
  const ini = files.find((f) => f.name === "basic.ini");
  const codec = files.find((f) => f.name === "streamEncoder.json");
  if (
    files.length !== 2 ||
    !ini ||
    !codec ||
    files.some((file) => file.size > 262144 || file.size === 0)
  )
    throw new Error("请选择 basic.ini 和 streamEncoder.json 两个文件");
  const [basic, settings] = await Promise.all([ini.text(), codec.text()]);
  return compareProfile(choice, basic, settings);
}
