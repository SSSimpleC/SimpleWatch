export interface ObsSetting {
  readonly key?: string;
  readonly label: string;
  readonly value: string;
  readonly note?: string;
}

type Option = string | number | boolean;
type Row = readonly [
  key: string,
  label: string,
  option: Option,
  display?: string,
  note?: string,
];

// OBS Studio 33.0.3: keep the visible CBR properties in plugin order and
// derive streamEncoder.json from the same rows. The stream supplies bitrate;
// only the destination machine knows the local VAAPI device path.
function settings(rows: readonly Row[]): {
  fields: readonly ObsSetting[];
  options: Readonly<Record<string, Option>>;
} {
  const fields: ObsSetting[] = [];
  const options: Record<string, Option> = {};
  for (const [key, label, option, value = String(option), note] of rows) {
    fields.push(note ? { key, label, value, note } : { key, label, value });
    if (key !== "bitrate" && key !== "vaapi_device") options[key] = option;
  }
  return { fields, options };
}

const bitrate = ["bitrate", "码率", "${bitrate}"] as const;
const keyframe = ["keyint_sec", "关键帧间隔（0=自动）", 1, "1 s"] as const;
export type ObsCodec = "h264" | "hevc";

function profiles(codec: ObsCodec) {
  const hevc = codec === "hevc";
  const profile = ["profile", "配置文件", hevc ? "main" : "high"] as const;
  // Only present on capable GPUs (obs-nvenc/nvenc-properties.c).
  const nvencExtras: Row[] = hevc
    ? [
        ["bframe_ref_mode", "参考 B 帧", 0, "禁用", "若有此项"],
        ["split_encode", "分割编码", 0, "自动", "若有此项"],
      ]
    : [];

  return {
    apple: {
      short: "Apple VT",
      name: hevc ? "Apple VT HEVC 硬件编码器" : "苹果 VT H264 硬件编码器",
      // OBSBasicSettings_Stream.cpp: Apple Silicon's AVE, not software or T2.
      id: hevc
        ? "com.apple.videotoolbox.videoencoder.ave.hevc"
        : "com.apple.videotoolbox.videoencoder.ave.avc",
      platform: "macOS",
      notice: "CBR 需要搭载 Apple 芯片的 Mac，并运行 macOS 13 或更新版本。",
      // mac-videotoolbox/encoder.c: AQ_INVALID = 0, AQ_AUTO = 1.
      ...settings([
        ["rate_control", "码率控制", "CBR"],
        bitrate,
        keyframe,
        profile,
        ["bframes", "使用 B 帧", false, "不勾选"],
        [
          "spatial_aq_mode",
          "空间自适应量化",
          1,
          "自动",
          "仅 macOS 15 及以上显示。",
        ],
      ]),
    },
    nvidia: {
      short: "NVIDIA",
      name: hevc ? "NVIDIA NVENC HEVC" : "NVIDIA NVENC H.264",
      id: hevc ? "obs_nvenc_hevc_tex" : "obs_nvenc_h264_tex",
      platform: "Windows · Linux",
      notice: "如果 OBS 提示编码过载，可将预设从 P5 降到 P4。",
      // obs-nvenc/nvenc-properties.c
      ...settings([
        ["rate_control", "比特率控制", "CBR", "恒定比特率（CBR）"],
        ["bitrate", "比特率", "${bitrate}"],
        ["keyint_sec", "关键帧间隔 (秒，0 = 自动)", 1, "1 s"],
        ["preset", "预设", "p5", "P5：慢速 (较高质量)"],
        ["tune", "调节", "ll", "低延迟"],
        ["multipass", "多次编码模式", "disabled", "单次编码"],
        profile,
        ["lookahead", "前向考虑", false, "不勾选"],
        ["adaptive_quantization", "自适应量化", false, "不勾选"],
        ["device", "GPU", -1, "-1", "仅检测到多个编码设备时显示。"],
        ["bf", "B 帧", 0, "0", "显卡不支持 B 帧时不显示。"],
        ...nvencExtras,
        ["opts", "自定义编码器选项", "", "留空"],
      ]),
    },
    intel: {
      short: "Intel",
      name: hevc ? "QuickSync HEVC" : "QuickSync H.264",
      id: hevc ? "obs_qsv11_hevc" : "obs_qsv11_v2",
      platform: "Windows",
      notice: "找不到 QuickSync 时，请确认 Intel 显卡已启用并安装了驱动。",
      // obs-qsv11/obs-qsv11.c: a legacy bf value would override bframes.
      ...settings([
        ["rate_control", "速率控制", "CBR"],
        bitrate,
        ["target_usage", "目标使用", "TU4", "TU4：均衡 (中等质量)"],
        profile,
        keyframe,
        ["latency", "延迟", "ultra-low"],
        ["bframes", "B 帧", 0],
      ]),
    },
    amd: {
      short: "AMD",
      name: hevc ? "AMD HW H.265 (HEVC)" : "AMD HW H.264 (AVC)",
      id: hevc ? "h265_texture_amf" : "h264_texture_amf",
      platform: "Windows",
      notice: hevc
        ? "AMD HEVC 按色彩格式选择档次。请用 NV12（8 位）并关闭预分析。此编码器没有单独的 B 帧选项。"
        : "AMD 没有单独的低延迟开关，请关闭预分析并将最大 B 帧设为 0。",
      // obs-ffmpeg/texture-amf.cpp
      ...settings([
        ["rate_control", "速率控制", "CBR"],
        bitrate,
        keyframe,
        ["preset", "预设", "balanced", "平衡"],
        ...(hevc ? [] : [["profile", "配置", "high"] as const]),
        ["pre_analysis", "预分析", false, "不勾选"],
        ...(hevc ? [] : [["bf", "最大B帧", 0] as const]),
        ["ffmpeg_opts", "AMF/FFmpeg 选项", "", "留空"],
      ]),
    },
    vaapi: {
      short: "VAAPI",
      name: hevc ? "FFmpeg VAAPI HEVC" : "FFmpeg VAAPI H.264",
      id: hevc ? "hevc_ffmpeg_vaapi_tex" : "ffmpeg_vaapi_tex",
      platform: "Linux",
      notice:
        "导入后请手选 Intel 或 AMD 的 VAAPI 设备，确认驱动在 " +
        (hevc ? "HEVC Main" : "High") +
        " 配置下支持 CBR。",
      // obs-ffmpeg/obs-ffmpeg-vaapi.c uses integer FFmpeg constants:
      // AV_PROFILE_HEVC_MAIN = 1, AV_PROFILE_H264_HIGH = 100, AV_LEVEL_UNKNOWN = -99.
      ...settings([
        ["vaapi_device", "VAAPI 设备", "手动选择本机显卡"],
        hevc
          ? ["profile", "配置", 1, "Main"]
          : ["profile", "配置", 100, "High"],
        ["level", "等级", -99, "Auto"],
        ["rate_control", "速率控制", "CBR"],
        bitrate,
        keyframe,
        ["bf", "最大B帧", 0, "0", "驱动不支持 B 帧时不显示。"],
        ["ffmpeg_opts", "FFmpeg 选项", "", "留空"],
      ]),
    },
  } as const;
}

export const obsHardware = profiles("h264");
const hevcHardware = profiles("hevc");
export type ObsHardwareId = keyof typeof obsHardware;

export function obsEncoder(hardware: ObsHardwareId, codec: ObsCodec = "h264") {
  return (codec === "hevc" ? hevcHardware : obsHardware)[hardware];
}
