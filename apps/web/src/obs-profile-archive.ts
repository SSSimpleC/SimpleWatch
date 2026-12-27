const profileFiles = ["basic.ini", "streamEncoder.json", "service.json"];
const maxFileBytes = 64 * 1024;
const windowsDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A single OBS profile, stored verbatim. The caller must supply credential-free text. */
export function buildObsProfileZip(
  folder: string,
  files: Readonly<Record<string, string>>,
): Uint8Array<ArrayBuffer> {
  if (
    typeof folder !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/.test(folder) ||
    windowsDevice.test(folder)
  ) {
    throw new Error("Invalid OBS profile folder");
  }
  if (
    Reflect.ownKeys(files).length !== profileFiles.length ||
    !profileFiles.every((name) => Object.hasOwn(files, name))
  ) {
    throw new Error("Expected exactly the three OBS profile files");
  }

  const encoder = new TextEncoder();
  const entries = profileFiles.map((name) => {
    const text = files[name];
    if (
      typeof text !== "string" ||
      !text.length ||
      text.length > maxFileBytes
    ) {
      throw new Error("Invalid OBS profile file");
    }
    const data = encoder.encode(text);
    if (data.length > maxFileBytes)
      throw new Error("OBS profile file too large");
    const path = encoder.encode(`${folder}/${name}`);
    return { path, data, crc: crc32(data) };
  });

  // ZIP32 STORE: local file headers + data, central directory, end record.
  const directoryOffset = entries.reduce(
    (size, { path, data }) => size + 30 + path.length + data.length,
    0,
  );
  const directorySize = entries.reduce(
    (size, { path }) => size + 46 + path.length,
    0,
  );
  const zip = new Uint8Array(directoryOffset + directorySize + 22);
  const view = new DataView(zip.buffer);
  const u16 = (offset: number, value: number) =>
    view.setUint16(offset, value, true);
  const u32 = (offset: number, value: number) =>
    view.setUint32(offset, value, true);

  let local = 0;
  let central = directoryOffset;
  for (const { path, data, crc } of entries) {
    u32(local, 0x04034b50);
    u32(central, 0x02014b50);
    u16(central + 4, 20); // Made by DOS-compatible ZIP 2.0
    u32(central + 42, local);
    // Both headers share the fields from version-needed to extra-field length.
    // Zero-initialized fields include STORE (method 0), time, and extra lengths.
    for (const start of [local + 4, central + 6]) {
      u16(start, 20);
      u16(start + 2, 0x0800); // UTF-8
      u16(start + 8, 0x0021); // DOS date 1980-01-01, deterministic
      u32(start + 10, crc);
      u32(start + 14, data.length);
      u32(start + 18, data.length);
      u16(start + 22, path.length);
    }
    zip.set(path, local + 30);
    zip.set(data, local + 30 + path.length);
    zip.set(path, central + 46);
    local += 30 + path.length + data.length;
    central += 46 + path.length;
  }

  u32(central, 0x06054b50);
  u16(central + 8, entries.length);
  u16(central + 10, entries.length);
  u32(central + 12, directorySize);
  u32(central + 16, directoryOffset);
  return zip;
}
