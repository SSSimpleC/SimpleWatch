import { describe, expect, it } from "vitest";

import { obsHardware } from "../src/obs-hardware.js";

const common = { rate_control: "CBR", keyint_sec: 1, profile: "high" };

describe("OBS 33.0.3 H.264 hardware profiles", () => {
  it("leaves only the numeric video bitrate for the stream to supply", () => {
    expect(Object.keys(obsHardware)).toEqual([
      "apple",
      "nvidia",
      "intel",
      "amd",
      "vaapi",
    ]);
    for (const { fields, options } of Object.values(obsHardware)) {
      const bitrate = fields.filter(({ value }) => value === "${bitrate}");
      expect(bitrate).toHaveLength(1);
      expect(bitrate[0]?.label).toMatch(/^(码率|比特率)$/);
      const exported = fields.filter(({ label }) => label !== "VAAPI 设备");
      expect(exported).toHaveLength(Object.keys(options).length + 1);
      expect(Object.keys(options)).not.toContain("bitrate");
      expect(Object.values(options)).not.toContain("${bitrate}");
    }
  });

  it("uses a boolean B-frame switch and integer AQ auto on Apple Silicon", () => {
    const { id, fields, options } = obsHardware.apple;
    expect(id).toBe("com.apple.videotoolbox.videoencoder.ave.avc");
    expect(options).toEqual({ ...common, bframes: false, spatial_aq_mode: 1 });
    expect(fields.map(({ value }) => value)).toEqual([
      "CBR",
      "${bitrate}",
      "1 s",
      "high",
      "不勾选",
      "自动",
    ]);
  });

  it("uses current NVENC keys, P5 with low latency and a single pass", () => {
    const { id, fields, options } = obsHardware.nvidia;
    expect(id).toBe("obs_nvenc_h264_tex");
    expect(obsHardware.nvidia.platform).toBe("Windows · Linux");
    expect(options).toEqual({
      ...common,
      preset: "p5",
      tune: "ll",
      multipass: "disabled",
      lookahead: false,
      adaptive_quantization: false,
      device: -1,
      bf: 0,
      opts: "",
    });
    expect(fields.map(({ label }) => label)).toEqual([
      "比特率控制",
      "比特率",
      "关键帧间隔 (秒，0 = 自动)",
      "预设",
      "调节",
      "多次编码模式",
      "配置文件",
      "前向考虑",
      "自适应量化",
      "GPU",
      "B 帧",
      "自定义编码器选项",
    ]);
  });

  it("uses QSV v2 without a legacy bf override or CBR look-ahead", () => {
    const { id, fields, options } = obsHardware.intel;
    expect(id).toBe("obs_qsv11_v2");
    expect(options).toEqual({
      ...common,
      target_usage: "TU4",
      latency: "ultra-low",
      bframes: 0,
    });
    expect(fields.map(({ label }) => label)).toEqual([
      "速率控制",
      "码率",
      "目标使用",
      "配置文件",
      "关键帧间隔（0=自动）",
      "延迟",
      "B 帧",
    ]);
  });

  it("uses AMF pre-analysis and bf, without inventing a latency option", () => {
    const { id, fields, options } = obsHardware.amd;
    expect(id).toBe("h264_texture_amf");
    expect(options).toEqual({
      ...common,
      preset: "balanced",
      pre_analysis: false,
      bf: 0,
      ffmpeg_opts: "",
    });
    expect(fields.map(({ label }) => label)).toEqual([
      "速率控制",
      "码率",
      "关键帧间隔（0=自动）",
      "预设",
      "配置",
      "预分析",
      "最大B帧",
      "AMF/FFmpeg 选项",
    ]);
  });

  it("uses Linux VAAPI integer constants without exporting a device path", () => {
    const { id, fields, options, platform } = obsHardware.vaapi;
    expect(id).toBe("ffmpeg_vaapi_tex");
    expect(platform).toBe("Linux");
    expect(options).toEqual({
      profile: 100,
      level: -99,
      rate_control: "CBR",
      keyint_sec: 1,
      bf: 0,
      ffmpeg_opts: "",
    });
    expect(fields.map(({ label, value }) => [label, value])).toEqual([
      ["VAAPI 设备", "手动选择本机显卡"],
      ["配置", "High"],
      ["等级", "Auto"],
      ["速率控制", "CBR"],
      ["码率", "${bitrate}"],
      ["关键帧间隔（0=自动）", "1 s"],
      ["最大B帧", "0"],
      ["FFmpeg 选项", "留空"],
    ]);
  });
});
