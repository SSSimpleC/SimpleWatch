import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildObsProfileZip } from "../src/obs-profile-archive.js";
import { profileFiles } from "../src/obs-setup.js";

const folder = "SimpleWatch-AppleVT-1080p30-5500-ABCDEF";
const files = {
  "basic.ini": "[General]\r\nName=示例直播 🎥\r\n",
  "service.json": '{"type":"whip_custom","settings":{"bearer_token":""}}',
  "streamEncoder.json": '{"bitrate":5500}',
};

// STORE has no compression stream. Extract using the directory, checking the
// local headers and each payload against Node's independent CRC implementation.
function extract(zip: Uint8Array) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const decode = new TextDecoder("utf-8", { fatal: true });
  const end = zip.length - 22;
  expect(u32(end)).toBe(0x06054b50);
  expect(u16(end + 8)).toBe(3);
  expect(u16(end + 10)).toBe(3);
  const directory = u32(end + 16);
  expect(directory + u32(end + 12)).toBe(end);

  const result = new Map<string, string>();
  let cursor = directory;
  let nextLocal = 0;
  for (let index = 0; index < 3; index++) {
    expect(u32(cursor)).toBe(0x02014b50);
    expect(u16(cursor + 8)).toBe(0x0800);
    expect(u16(cursor + 10)).toBe(0);
    const local = u32(cursor + 42);
    expect(local).toBe(nextLocal);
    expect(u32(local)).toBe(0x04034b50);
    expect(zip.slice(local + 4, local + 30)).toEqual(
      zip.slice(cursor + 6, cursor + 32),
    );
    const nameLength = u16(cursor + 28);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    expect(zip.slice(local + 30, local + 30 + nameLength)).toEqual(name);
    const start = local + 30 + nameLength + u16(local + 28);
    nextLocal = start + u32(cursor + 20);
    const bytes = zip.subarray(start, nextLocal);
    expect(bytes.length).toBe(u32(cursor + 24));
    expect(crc32(bytes)).toBe(u32(cursor + 16));
    result.set(decode.decode(name), decode.decode(bytes));
    cursor += 46 + nameLength + u16(cursor + 30) + u16(cursor + 32);
  }
  expect(nextLocal).toBe(directory);
  expect(cursor).toBe(end);
  return result;
}

describe("OBS profile ZIP", () => {
  it("extracts an Apple HEVC profile with a custom rate and empty WHIP credentials", () => {
    const { name, files: output } = profileFiles(
      {
        hardware: "apple",
        preset: "balanced",
        rate: 4800,
        fps: 60,
        codec: "hevc",
      },
      "12ABCD",
    );
    const extracted = extract(buildObsProfileZip(name, output));
    expect(extracted.size).toBe(3);
    expect(extracted.get(name + "/basic.ini")).toContain("FPSCommon=60");
    expect(extracted.get(name + "/basic.ini")).toContain(
      "Encoder=com.apple.videotoolbox.videoencoder.ave.hevc",
    );
    expect(JSON.parse(extracted.get(name + "/service.json")!)).toMatchObject({
      type: "whip_custom",
      settings: { server: "", bearer_token: "" },
    });
    expect(
      JSON.parse(extracted.get(name + "/streamEncoder.json")!),
    ).toMatchObject({
      profile: "main",
      bframes: false,
      bitrate: 4800,
    });
  });

  it("extracts only the supplied UTF-8 files in one directory", () => {
    const extracted = extract(buildObsProfileZip(folder, files));
    expect(extracted.size).toBe(3);
    for (const [name, text] of Object.entries(files)) {
      expect(extracted.get(`${folder}/${name}`)).toBe(text);
    }
  });

  it("rejects unsafe, reserved, or oversized directory names", () => {
    for (const name of [
      "",
      ".",
      "..",
      "../obs",
      "a/b",
      "a\\b",
      "C:",
      "a\0",
      "a\n",
      "obs.",
      "a b",
      "直播",
      "-obs",
      "con",
      "Lpt1",
      "COM9",
      "A".repeat(81),
    ]) {
      expect(() => buildObsProfileZip(name, files)).toThrow(/folder/);
    }
  });

  it("rejects missing, additional and substituted filenames", () => {
    const partial = { "basic.ini": "ini", "service.json": "{}" };
    for (const invalid of [
      partial,
      { ...files, "recordEncoder.json": "{}" },
      { ...partial, "../streamEncoder.json": "{}" },
      { ...files, "basic.ini": "" },
    ]) {
      expect(() => buildObsProfileZip(folder, invalid)).toThrow();
    }
  });

  it("limits each file by UTF-8 bytes, including at the 64 KiB boundary", () => {
    const name = "A".repeat(80);
    const text = "é".repeat(32768);
    const zip = buildObsProfileZip(name, { ...files, "basic.ini": text });
    expect(extract(zip).get(`${name}/basic.ini`)).toBe(text);
    for (const key of Object.keys(files)) {
      for (const oversized of [text + "a", "A".repeat(65537)]) {
        expect(() =>
          buildObsProfileZip(folder, { ...files, [key]: oversized }),
        ).toThrow();
      }
    }
  });
});
