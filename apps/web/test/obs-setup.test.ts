import { describe, expect, it, vi } from "vitest";
import { obsHardware } from "../src/obs-hardware.js";
import {
  checkSelectedFiles,
  compareProfile,
  obsPresets,
  profileFiles,
  savedChoice,
  setupSteps,
  validRate,
  type ObsChoice,
} from "../src/obs-setup.js";

const choice: ObsChoice = {
  hardware: "intel",
  preset: "motion",
  fps: 30,
  rate: 5250,
};
const { files } = profileFiles(choice, "ABC123");
const basic = files["basic.ini"];
const encoder = files["streamEncoder.json"];

const hardware = [
  [
    "apple",
    "AppleVT",
    "com.apple.videotoolbox.videoencoder.ave.avc",
    { bframes: false, spatial_aq_mode: 1 },
  ],
  [
    "nvidia",
    "NVENC",
    "obs_nvenc_h264_tex",
    {
      bf: 0,
      preset: "p5",
      tune: "ll",
      multipass: "disabled",
      lookahead: false,
      adaptive_quantization: false,
      device: -1,
      opts: "",
    },
  ],
  [
    "intel",
    "QSV",
    "obs_qsv11_v2",
    { bframes: 0, target_usage: "TU4", latency: "ultra-low" },
  ],
  [
    "amd",
    "AMF",
    "h264_texture_amf",
    { bf: 0, preset: "balanced", pre_analysis: false, ffmpeg_opts: "" },
  ],
  [
    "vaapi",
    "VAAPI",
    "ffmpeg_vaapi_tex",
    { bf: 0, level: -99, ffmpeg_opts: "" },
  ],
] as const;
const presets = [
  ["balanced", 1920, 1080, 5500],
  ["detail", 1920, 1080, 8000],
  ["motion", 1600, 900, 4800],
  ["lite", 1280, 720, 3200],
] as const;

describe("credential-free OBS exports", () => {
  it("has fixtures for every hardware and quality choice", () => {
    expect(Object.keys(obsHardware).sort()).toEqual(
      hardware.map(([id]) => id).sort(),
    );
    expect(Object.keys(obsPresets).sort()).toEqual(
      presets.map(([id]) => id).sort(),
    );
  });

  for (const [id, code, plugin, options] of hardware) {
    for (const [preset, width, height, rate] of presets) {
      it.each([30, 60] as const)(
        "round-trips " +
          id +
          " / " +
          preset +
          " at %i fps with the expected OBS types",
        (fps) => {
          expect(obsPresets[preset]).toMatchObject({ width, height, rate });
          const selected = { hardware: id, preset, rate, fps };
          const { name, files: output } = profileFiles(selected, "01ABCD");
          expect(name).toBe(
            ["SimpleWatch", code, height + "p" + fps, rate, "01ABCD"].join("-"),
          );
          expect(Object.keys(output).sort()).toEqual([
            "basic.ini",
            "service.json",
            "streamEncoder.json",
          ]);
          expect(JSON.parse(output["service.json"])).toEqual({
            type: "whip_custom",
            settings: {
              service: "WHIP",
              server: "",
              bearer_token: "",
              use_auth: false,
              bwtest: false,
            },
          });
          const ini = output["basic.ini"];
          expect(ini).not.toMatch(/token|password|server=|https?:|streamkey/i);
          const sections = new Map(
            ini
              .trimEnd()
              .split("\r\n\r\n")
              .map((section) => {
                const [header, ...lines] = section.split("\r\n");
                return [header, lines] as const;
              }),
          );
          expect(sections.get("[General]")).toEqual(["Name=" + name]);
          expect(sections.get("[Output]")).toEqual(
            expect.arrayContaining(["Mode=Advanced", "DelayEnable=false"]),
          );
          expect(sections.get("[Video]")).toEqual(
            expect.arrayContaining([
              "BaseCX=1920",
              "BaseCY=1080",
              "OutputCX=" + width,
              "OutputCY=" + height,
              "FPSType=0",
              "FPSCommon=" + fps,
              "ColorFormat=NV12",
              "ColorSpace=709",
              "ColorRange=Partial",
            ]),
          );
          expect(sections.get("[AdvOut]")).toEqual(
            expect.arrayContaining([
              "Encoder=" + plugin,
              "AudioEncoder=ffmpeg_opus",
              "TrackIndex=1",
              "Track1Bitrate=192",
              "RescaleFilter=0",
              "ApplyServiceSettings=true",
            ]),
          );
          expect(sections.get("[Audio]")).toEqual(
            expect.arrayContaining(["SampleRate=48000", "ChannelSetup=Stereo"]),
          );
          expect(sections.get("[Stream1]")).toContain(
            "WHIPSimulcastTotalLayers=1",
          );
          const codec = output["streamEncoder.json"];
          expect(JSON.parse(codec)).toEqual({
            rate_control: "CBR",
            bitrate: rate,
            keyint_sec: 1,
            profile: id === "vaapi" ? 100 : "high",
            ...options,
          });
          const rows = setupSteps(selected).flatMap((step) => step.rows);
          expect(rows.find((row) => row.key === "Video.FPSCommon")?.value).toBe(
            String(fps),
          );
          expect(rows.filter((row) => row.copy).map((row) => row.copy)).toEqual(
            ["address", "token"],
          );
          expect(rows.some((row) => row.key === "Video.ScaleType")).toBe(
            height < 1080,
          );
          expect(compareProfile(selected, ini, codec)).toEqual({
            issues: [],
            matched: rows.filter((row) => row.expected !== undefined).length,
          });
        },
      );
    }
  }

  it("keeps custom rates across the guide, download and comparison", () => {
    expect(
      setupSteps(choice)
        .flatMap((step) => step.rows)
        .find((row) => row.key === "bitrate")?.value,
    ).toBe("5250 Kbps");
    expect(basic).toContain("Name=SimpleWatch-QSV-900p30-5250-ABC123");
    expect(JSON.parse(encoder)).toMatchObject({ bitrate: 5250 });
    expect(compareProfile(choice, basic, encoder).issues).toEqual([]);
    for (const suffix of [
      "",
      "ABCDEF1",
      "123abf",
      "../abc",
      "ZZZZZZ",
      "123456\n",
    ]) {
      expect(() => profileFiles(choice, suffix)).toThrow();
    }
  });
});

describe("OBS 33.0.3 opt-in HEVC hardware exports", () => {
  const hevc = {
    apple: [
      "com.apple.videotoolbox.videoencoder.ave.hevc",
      { profile: "main", bframes: false, spatial_aq_mode: 1 },
    ],
    nvidia: [
      "obs_nvenc_hevc_tex",
      {
        profile: "main",
        bf: 0,
        preset: "p5",
        tune: "ll",
        multipass: "disabled",
        lookahead: false,
        adaptive_quantization: false,
        device: -1,
        opts: "",
        bframe_ref_mode: 0,
        split_encode: 0,
      },
    ],
    intel: [
      "obs_qsv11_hevc",
      {
        profile: "main",
        bframes: 0,
        target_usage: "TU4",
        latency: "ultra-low",
      },
    ],
    amd: [
      "h265_texture_amf",
      { preset: "balanced", pre_analysis: false, ffmpeg_opts: "" },
    ],
    vaapi: [
      "hevc_ffmpeg_vaapi_tex",
      { profile: 1, bf: 0, level: -99, ffmpeg_opts: "" },
    ],
  } as const;
  for (const [id, code, avc] of hardware) {
    const [encoderId, options] = hevc[id];
    for (const [preset, , height, rate] of presets) {
      it.each([30, 60] as const)(
        "changes only codec settings and name for " +
          id +
          " / " +
          preset +
          " at %i fps",
        (fps) => {
          const base = { hardware: id, preset, rate, fps };
          const selected: ObsChoice = { ...base, codec: "hevc" };
          const reference = profileFiles(base, "123ABC");
          expect(profileFiles({ ...base, codec: "h264" }, "123ABC")).toEqual(
            reference,
          );
          const { name, files: output } = profileFiles(selected, "123ABC");
          expect(name).toBe(
            [
              "SimpleWatch",
              code,
              "H265",
              height + "p" + fps,
              rate,
              "123ABC",
            ].join("-"),
          );
          expect(output["service.json"]).toBe(reference.files["service.json"]);
          const ini = output["basic.ini"];
          expect(ini).toBe(
            reference.files["basic.ini"]
              .replace(reference.name, name)
              .replace(avc, encoderId),
          );
          const settings = output["streamEncoder.json"];
          expect(JSON.parse(settings)).toEqual({
            rate_control: "CBR",
            bitrate: rate,
            keyint_sec: 1,
            ...options,
          });
          const rows = setupSteps(selected).flatMap((s) => s.rows);
          const video = rows.find((row) => row.key === "AdvOut.Encoder");
          expect(video?.expected).toBe(encoderId);
          expect(video?.value).toMatch(/HEVC/);
          expect(compareProfile(selected, ini, settings).issues).toEqual([]);
          expect(compareProfile(base, ini, settings).issues).toContainEqual(
            expect.objectContaining({ label: "视频编码器", missing: false }),
          );
        },
      );
    }
  }
  it("persists only explicit HEVC opt-in without copying arbitrary settings", () => {
    const restore = (codec: unknown) =>
      savedChoice(
        JSON.stringify({ ...choice, codec, token: "private" }),
        "MacIntel",
      );
    expect(restore("hevc")).toEqual({ ...choice, codec: "hevc" });
    for (const codec of [undefined, "h264", "AV1", "constructor", ["hevc"]])
      expect(restore(codec)).toEqual(choice);
  });
});

describe("OBS profile inspection", () => {
  it("detects a stale 30 fps export after changing only the frame rate", () => {
    const selected: ObsChoice = { ...choice, fps: 60 };
    const { name, files: updated } = profileFiles(selected, "ABC123");
    expect(name).toBe("SimpleWatch-QSV-900p60-5250-ABC123");
    expect(updated["streamEncoder.json"]).toBe(encoder);
    expect(compareProfile(selected, basic, encoder).issues).toEqual([
      { step: 1, label: "常用帧率", value: "60", missing: false },
    ]);
  });

  it("accepts either file order, UTF-8 BOM and LF, up to 256 KiB per file", async () => {
    const ini = new File([basic.padEnd(256 * 1024, " ")], "basic.ini");
    const json = new File([encoder], "streamEncoder.json");
    expect((await checkSelectedFiles(choice, [json, ini])).issues).toEqual([]);
    expect(
      compareProfile(
        choice,
        "\uFEFF" + basic.replaceAll("\r\n", "\n"),
        "\uFEFF" + encoder,
      ).issues,
    ).toEqual([]);
  });

  it("rejects a bad selection before reading any file, including service.json", async () => {
    const ini = new File([basic], "basic.ini");
    const json = new File([encoder], "streamEncoder.json");
    const service = new File(["do-not-read"], "service.json");
    const empty = new File([], "streamEncoder.json");
    const large = new File([new Uint8Array(262145)], "basic.ini");
    const reads = [ini, json, service, empty, large].map((file) =>
      vi.spyOn(file, "text"),
    );
    for (const selected of [
      [],
      [ini],
      [ini, ini],
      [ini, service],
      [ini, json, service],
      [ini, empty],
      [large, json],
    ]) {
      await expect(checkSelectedFiles(choice, selected)).rejects.toThrow();
    }
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("distinguishes missing defaults from mismatches and never repeats private values", () => {
    const marker = "LOCAL_PRIVATE_VALUE";
    const ini = basic
      .replace("Track1Bitrate=192", "Track1Bitrate=" + marker)
      .replace("DelayEnable=false", "")
      .concat("\r\n[Other]\r\nLocation=/Users/" + marker);
    const codec = JSON.stringify({
      bitrate: marker,
      path: marker,
      rate_control: "CBR",
    });
    const report = compareProfile(choice, ini, codec);
    expect(JSON.stringify(report)).not.toContain(marker);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        { step: 5, label: "音频码率", value: "192 Kbps", missing: false },
        { step: 6, label: "直播延迟 → 启用", value: "不勾选", missing: true },
        { step: 4, label: "码率", value: "5250 Kbps", missing: false },
        { step: 4, label: "配置文件", value: "high", missing: true },
      ]),
    );
    expect(report.matched + report.issues.length).toBe(
      compareProfile(choice, basic, encoder).matched,
    );
  });

  it.each([
    ["BaseCY=1080", "BaseCY=720", "1920 × 1080"],
    ["OutputCY=900", "", "1600 × 900"],
    ["FPSType=0", "FPSType=1", "30"],
  ])("checks the companion field %s", (original, next, value) => {
    const { issues } = compareProfile(
      choice,
      basic.replace(original, next),
      encoder,
    );
    expect(issues).toEqual([
      expect.objectContaining({ step: 1, value, missing: !next }),
    ]);
  });

  it("warns when old QSV keys override ultra-low latency and hides raw parse errors", () => {
    for (const legacy of ['"async_depth":4', '"la_depth":15']) {
      expect(
        compareProfile(choice, basic, encoder.replace("{", "{" + legacy + ","))
          .issues,
      ).toEqual([
        expect.objectContaining({ step: 4, label: "旧版延迟覆盖项" }),
      ]);
    }
    expect(
      compareProfile(choice, basic, encoder.replace("{", '{"async_depth":1,'))
        .issues,
    ).toEqual([]);
    expect(() =>
      compareProfile(choice, basic, "{unrelated_private_path}"),
    ).toThrow(/^配置格式不正确$/);
  });

  it("detects a legacy QSV override and distinguishes numeric zero from false", () => {
    const extra = (bf: number) => encoder.replace("{", '{"bf":' + bf + ",");
    expect(compareProfile(choice, basic, extra(0)).issues).toEqual([]);
    expect(compareProfile(choice, basic, extra(2)).issues).toEqual([
      expect.objectContaining({
        step: 4,
        label: "旧版 B 帧覆盖项",
        missing: false,
      }),
    ]);
    const wrong = encoder.replace(/"bframes":\s*0/, '"bframes": false');
    expect(compareProfile(choice, basic, wrong).issues).toEqual([
      expect.objectContaining({ step: 4, label: "B 帧", missing: false }),
    ]);
  });

  it("rejects malformed or ambiguous configuration", () => {
    for (const invalid of [
      "",
      "[General]\nName=other",
      basic + "\n[Output]\nMode=Simple",
    ]) {
      expect(() => compareProfile(choice, invalid, encoder)).toThrow();
    }
    for (const invalid of ["{", "null", "false", "1", "[]", '"text"']) {
      expect(() => compareProfile(choice, basic, invalid)).toThrow();
    }
  });
});

describe("OBS preferences", () => {
  it("defaults to 60 fps without overwriting explicit 30 fps preferences", () => {
    const legacy = { hardware: "intel", preset: "motion", rate: 5250 };
    expect(savedChoice(null, "MacIntel")).toMatchObject({
      fps: 60,
      preset: "balanced",
    });
    for (const fps of [undefined, 30, "60", 120]) {
      expect(
        savedChoice(JSON.stringify({ ...legacy, fps }), "MacIntel"),
      ).toEqual({ ...choice, fps: fps === 30 ? 30 : 60 });
    }
    const selected = { ...choice, fps: 60, codec: "hevc" };
    expect(savedChoice(JSON.stringify(selected), "MacIntel")).toEqual(selected);
  });

  it("enforces integer steps and both bitrate limits on export", () => {
    for (const rate of [1500, 1550, 11950, 12000]) {
      expect(validRate(rate)).toBe(true);
      expect(() => profileFiles({ ...choice, rate }, "ABCDEF")).not.toThrow();
    }
    for (const rate of [-50, 0, 1450, 1501, 1550.5, 12050, Infinity, NaN]) {
      expect(validRate(rate)).toBe(false);
      expect(() => profileFiles({ ...choice, rate }, "ABCDEF")).toThrow();
    }
  });

  it("restores only known fields and ignores unsafe or broken preferences", () => {
    expect(
      savedChoice(
        JSON.stringify({ ...choice, token: "ignore-me" }),
        "MacIntel",
      ),
    ).toEqual(choice);
    for (const saved of [
      null,
      "{",
      "false",
      "[]",
      "{}",
      ...[
        { hardware: "constructor" },
        { hardware: "__proto__" },
        { preset: "toString" },
        { preset: "unknown" },
        { rate: "5250" },
        { rate: 5251 },
      ].map((change) => JSON.stringify({ ...choice, ...change })),
    ]) {
      expect(savedChoice(saved, "Linux x86_64")).toEqual({
        hardware: "vaapi",
        preset: "balanced",
        fps: 60,
        rate: 5500,
      });
    }
    for (const platform of ["MacIntel", "iPhone", "iPad"])
      expect(savedChoice(null, platform).hardware).toBe("apple");
    expect(savedChoice(null, "Win32").hardware).toBe("nvidia");
  });
});
