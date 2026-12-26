/* global document, Image, window */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

// Offline OBS media source. No user footage, capture devices or live server.
// macOS generation requires VideoToolbox; --check can be used on other hosts.
const repo = resolve(import.meta.dirname, "../..");
const fps = 30,
  seconds = 24,
  n = seconds * fps;
const usage =
  "node tools/testing/live-calibration.mjs [--check path/to/check.mp4]";

async function render(file) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(repo, ".cache/playwright");
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({
    args: ["--disable-background-networking", "--mute-audio", "--disable-gpu"],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    await page.route("**/*", (route) => route.abort());
    const logo = readFileSync(
      join(repo, "apps/web/public/favicon.svg"),
    ).toString("base64");
    await page.evaluate(async (logo) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1920;
      canvas.height = 1080;
      const c = canvas.getContext("2d", { alpha: false });
      const img = new Image();
      img.src = "data:image/svg+xml;base64," + logo;
      await img.decode();
      const { sin, cos, PI, max, min, floor } = Math,
        tau = PI * 2;
      const a = "#a9f4de",
        b = "#93c2ff",
        ink = "#eef4ff",
        dim = "#98b0ce";
      const label = (
        v,
        x,
        y,
        size,
        color = ink,
        align = "left",
        wt = 500,
        mono = false,
      ) => {
        c.textAlign = align;
        c.textBaseline = "middle";
        c.fillStyle = color;
        c.font =
          wt +
          " " +
          size +
          "px " +
          (mono
            ? "Menlo, monospace"
            : "-apple-system, BlinkMacSystemFont, Arial, sans-serif");
        c.fillText(v, x, y);
      };
      function rounded(x, y, w, h, r, color, stroke) {
        c.beginPath();
        c.roundRect(x, y, w, h, r);
        c.fillStyle = color;
        c.fill();
        if (stroke) {
          c.strokeStyle = stroke;
          c.lineWidth = 2;
          c.stroke();
        }
      }
      const pad = (n, len = 2) => String(n).padStart(len, "0");
      window.draw = function draw(f) {
        const t = f / 30,
          phase = t % 4;
        const bg = c.createLinearGradient(0, 0, 1920, 1080);
        bg.addColorStop(0, "#0f2133");
        bg.addColorStop(0.5, "#07111e");
        bg.addColorStop(1, "#121e36");
        c.fillStyle = bg;
        c.fillRect(0, 0, 1920, 1080);
        const glow = c.createRadialGradient(960, 980, 10, 960, 980, 1020);
        glow.addColorStop(0, "#154257");
        glow.addColorStop(1, "#0f273000");
        c.fillStyle = glow;
        c.fillRect(0, 0, 1920, 1080);
        c.drawImage(img, 85, 65, 88, 88);
        label("SimpleWatch", 190, 112, 52, ink, "left", 700);
        label("直播校准", 568, 113, 38, dim);
        label(
          "1080p   /   30 fps   /   48 kHz",
          1810,
          112,
          35,
          dim,
          "right",
          500,
          true,
        );
        rounded(100, 188, 1720, 2, 1, "#304153");
        for (let k = 0; k < 2; k++) {
          const cx = k ? 1615 : 305,
            s = phase - 2 * k,
            amt = max(0, min(1, (s - 0.2) / 0.12, (1.8 - s) / 0.12)),
            light = amt > 0.016;
          const color = k ? b : a;
          c.save();
          c.translate(cx, 438);
          if (light) {
            const g = c.createRadialGradient(0, 0, 26, 0, 0, 288);
            g.addColorStop(0, color + "44");
            g.addColorStop(1, color + "00");
            c.fillStyle = g;
            c.fillRect(-300, -300, 600, 600);
          }
          c.beginPath();
          c.arc(0, 0, 114, 0, tau);
          c.fillStyle = light ? color : "#18283b";
          c.fill();
          c.strokeStyle = light ? color : "#45556b";
          c.lineWidth = 2;
          c.stroke();
          for (let j = 0; j < 66; j++) {
            const phi = (j * tau) / 66;
            c.save();
            c.rotate(phi);
            rounded(
              -2,
              132,
              4,
              10 +
                amt *
                  (23 + 18 * sin(3 * phi + t * 15) + 12 * cos(7 * phi - t * 5)),
              2,
              light ? color : "#53677d",
            );
            c.restore();
          }
          label(
            k ? "R" : "L",
            0,
            4,
            126,
            light ? "#081522" : dim,
            "center",
            700,
            true,
          );
          label(
            k ? "右声道" : "左声道",
            0,
            235,
            43,
            light ? color : dim,
            "center",
            600,
          );
          c.restore();
        }
        label("秒  .  毫秒", 960, 275, 32, dim, "center", 500);
        label(pad(floor(t)), 843, 442, 196, ink, "right", 600, true);
        label(
          "." + pad(Math.round(((f % 30) * 1000) / 30), 3),
          846,
          442,
          196,
          a,
          "left",
          600,
          true,
        );
        label(
          "FRAME  " + pad(f, 3) + "  /  719",
          960,
          607,
          43,
          dim,
          "center",
          500,
          true,
        );
        for (let j = 0; j < 30; j++)
          rounded(
            552 + j * 27.4,
            671,
            20,
            11,
            5,
            j === f % 30 ? ink : j < f % 30 ? a : "#355066",
          );
        const pos = 960 - 770 * cos((t * tau) / 4);
        for (let r = 0; r < 42; r++) {
          c.beginPath();
          c.strokeStyle = (r < 20 ? a : b) + (54 + r * 3).toString(16);
          c.lineWidth = 2.3;
          for (let x = 0; x <= 1920; x += 8) {
            const j = x / 1920,
              h = r / 42;
            const y =
              905 +
              (h - 0.5) * 140 +
              sin(j * 13 + t * 3 + h * 4) * 63 * cos(j * 5 - t * 2 + h) +
              sin(j * 7 + t * 5 + h * 2) * 25;
            if (!x) c.moveTo(x, y);
            else c.lineTo(x, y);
          }
          c.stroke();
        }
        c.save();
        c.shadowBlur = 35;
        c.shadowColor = ink;
        rounded(pos - 6, 755, 12, 245, 6, "#ecf9ff");
        c.restore();
        rounded(0, 1070, (1920 * f) / 719, 10, 2, a);
        return canvas.toDataURL("image/jpeg", 0.98).split(",")[1];
      };
    }, logo);

    // Use the frame number, not elapsed render time. The encoded clock is
    // exact even when the machine is slower than real time.
    async function* images() {
      for (let i = 0; i < n; i++) {
        const frame = await page.evaluate((index) => window.draw(index), i);
        yield Buffer.from(frame, "base64");
      }
    }
    // A short ramp on filtered noise avoids clicks at each L / R change.
    const noise = (seed) =>
      `anoisesrc=r=48000:d=${seconds}:seed=${seed}:a=0.19:c=white,bandpass=f=1100:width_type=h:w=520,lowpass=f=6500`;
    const gate = (i, offset) =>
      `[${i}:a]asetpts=PTS-STARTPTS,asetnsamples=n=240:p=1,volume='max(0,min(min((mod(t,4)-${offset + 0.2})/0.12,(${offset + 1.8}-mod(t,4))/0.12),1))':eval=frame[a${i}]`;
    const audio =
      gate(1, 0) +
      ";" +
      gate(2, 2) +
      ";[a1][a2]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR[a]";
    const proc = spawn(
      "ffmpeg",
      [
        "-n",
        "-v",
        "error",
        "-framerate",
        String(fps),
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-i",
        "pipe:0",
        "-f",
        "lavfi",
        "-i",
        noise(113),
        "-f",
        "lavfi",
        "-i",
        noise(798),
        "-filter_complex",
        audio,
        "-map",
        "0:v",
        "-map",
        "[a]",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "h264_videotoolbox",
        "-allow_sw",
        "0",
        "-b:v",
        "8500k",
        "-realtime",
        "true",
        "-bf",
        "0",
        "-g",
        String(fps),
        "-c:a",
        "aac",
        "-ar",
        "48000",
        "-b:a",
        "224k",
        "-t",
        String(seconds),
        "-movflags",
        "+faststart",
        file,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );

    try {
      const [[code]] = await Promise.all([
        once(proc, "exit"),
        pipeline(Readable.from(images()), proc.stdin),
      ]);
      if (code !== 0)
        throw new Error("视频编码失败，检查 FFmpeg 的 VideoToolbox 支持");
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    }
  } finally {
    await browser.close();
  }
}

function verify(file) {
  const details = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,codec_name,width,height,nb_frames,avg_frame_rate,channels,sample_rate,duration,start_time",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" },
    ),
  );
  const video = details.streams.find((s) => s.codec_type === "video"),
    audio = details.streams.find((s) => s.codec_type === "audio");
  if (
    details.streams.length !== 2 ||
    video?.codec_name !== "h264" ||
    video.width !== 1920 ||
    video.height !== 1080 ||
    video.avg_frame_rate !== "30/1" ||
    Number(video.nb_frames) !== n ||
    audio?.codec_name !== "aac" ||
    audio.channels !== 2 ||
    Number(audio.sample_rate) !== 48000 ||
    [audio, video].some(
      (stream) =>
        Number(stream.start_time) !== 0 ||
        !Number.isFinite(Number(stream.duration)) ||
        Math.abs(Number(stream.duration) - seconds) > 0.04,
    )
  )
    throw Error("应为零时刻起始的 24 秒 H.264 1080p30，单条 48 kHz 双声道 AAC");
  const pts = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=pts_time",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .map(Number);
  if (
    pts.length !== n ||
    pts.some((v, i) => !Number.isFinite(v) || Math.abs(v - i / fps) > 0.00001)
  )
    throw Error("视频时间戳不连续");
  const decode = (args, maxBuffer) =>
    execFileSync(
      "ffmpeg",
      ["-v", "error", "-nostdin", "-i", file, ...args, "-"],
      { maxBuffer },
    );
  const pcm = decode(["-map", "0:a:0", "-f", "f32le"], 12000000);
  const rgb = decode(
    [
      "-map",
      "0:v:0",
      "-an",
      "-vf",
      "scale=192:108:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
    ],
    48000000,
  );
  if (pcm.length < seconds * 48000 * 8 || rgb.length !== n * 192 * 108 * 3)
    throw Error("音视频样本数量不够");
  // Probe the lit disc beside its letter, not the glyph or decorative bars.
  const light = (frame, side) =>
    rgb[(frame * 192 * 108 + 41 * 192 + (side ? 155 : 24)) * 3 + 1];
  const samplesPerFrame = 48000 / fps;
  const level = (frame, side) => {
    let power = 0;
    const start = frame * samplesPerFrame;
    for (let i = start; i < start + samplesPerFrame; i++)
      power += pcm.readFloatLE((2 * i + side) * 4) ** 2;
    return 10 * Math.log10(power / samplesPerFrame);
  };
  // The visual gate is open strictly between 0.2 s and 1.8 s of each
  // 2 s interval. Allow one frame at either edge for the noise fade and
  // AAC windowing. A centre-only RMS check can miss an entire 100 ms slip.
  for (let frame = 0; frame < n; frame++) {
    const phase = frame % (2 * fps);
    const side = frame % (4 * fps) < 2 * fps ? 0 : 1;
    const lit = phase > 0.2 * fps && phase < 1.8 * fps;
    const audible = level(frame, side);
    if (
      !(
        light(frame, 1 - side) < 80 &&
        level(frame, 1 - side) < -60 &&
        (lit ? light(frame, side) > 100 : light(frame, side) < 80)
      )
    )
      throw Error(`第 ${frame} 帧声道或亮灯不匹配`);
    const steady = phase > 0.2 * fps + 1 && phase < 1.8 * fps - 1;
    const quiet = phase < 0.2 * fps || phase > 1.8 * fps;
    if (
      Number.isNaN(audible) ||
      (steady && audible <= -50) ||
      (quiet && audible >= -60)
    )
      throw Error(`第 ${frame} 帧声音与亮灯时序不符`);
  }
  console.log("通过：720 帧时间戳、12 段左右声道及逐帧亮灯与声音时序。", file);
}
const [option, arg] = process.argv.slice(2);
if (option === "--check" && arg && process.argv.length === 4) {
  verify(resolve(arg));
} else if (option === undefined) {
  if (process.platform !== "darwin")
    throw Error("生成样片需要 macOS 硬件编码；可用 --check 验证已有样片");
  const root = join(repo, "output/playwright/prism/encoder-lab");
  mkdirSync(root, { recursive: true });
  const file = join(mkdtempSync(join(root, "av-")), "SimpleWatch-AV-Check.mp4");
  await render(file);
  verify(file);
} else {
  throw Error(usage);
}
