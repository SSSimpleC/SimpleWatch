import { hevcProbeClip } from "./hevc-probe-clip.js";

export interface HevcProbeResult {
  sample: "decoded" | "failed" | "busy" | "unknown";
  offer: "offered" | "missing" | "unknown";
}

async function offerCheck(pc: RTCPeerConnection) {
  await import("./vendor/mediamtx-reader.js");
  if (pc.signalingState === "closed") throw new Error("Probe closed");
  return window.MediaMTXWebRTCReader.canOfferHevc(pc);
}

function probeOffer(
  signal: AbortSignal,
  check: (pc: RTCPeerConnection) => Promise<boolean>,
): Promise<HevcProbeResult["offer"]> {
  return new Promise((resolve) => {
    let peer: RTCPeerConnection | undefined;
    const cancel = () => finish("unknown");
    function finish(result: HevcProbeResult["offer"]) {
      signal.removeEventListener("abort", cancel);
      peer?.close();
      peer = undefined;
      resolve(result);
    }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel);
    try {
      peer = new RTCPeerConnection({ iceServers: [] });
      void check(peer).then(
        (offered) => finish(offered ? "offered" : "missing"),
        cancel,
      );
    } catch {
      cancel();
    }
  });
}

// Verify the actual frame of our private solid teal sample. Neither an MP4
// capability string nor a resolved play() by itself proves it decoded.
function probeSample(
  video: HTMLVideoElement,
  preview: HTMLCanvasElement,
  signal: AbortSignal,
): Promise<HevcProbeResult["sample"]> {
  return new Promise((resolve) => {
    let src: string | undefined;
    let done = false;
    const cancel = () => finish("unknown");
    const error = () =>
      finish(
        video.error?.code === 3 || video.error?.code === 4
          ? "failed"
          : "unknown",
      );
    function frame() {
      if (
        done ||
        video.readyState < 2 ||
        video.videoWidth !== 1920 ||
        video.videoHeight !== 1080
      )
        return;
      try {
        const ctx = preview.getContext("2d");
        if (!ctx) return cancel();
        ctx.drawImage(video, 0, 0, preview.width, preview.height);
        const [r = 0, g = 0, b = 0] = ctx.getImageData(1, 1, 1, 1).data;
        if (r < 100 && g > 120 && b > 120 && Math.abs(g - b) < 50)
          finish("decoded");
      } catch {
        // Pixel reads can be blocked by privacy settings.
        cancel();
      }
    }
    function finish(result: HevcProbeResult["sample"]) {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", cancel);
      video.removeEventListener("error", error);
      video.removeEventListener("loadeddata", frame);
      video.removeEventListener("ended", frame);
      try {
        if (src) {
          video.pause();
          video.removeAttribute("src");
          video.load();
        }
      } finally {
        if (src) URL.revokeObjectURL(src);
        resolve(result);
      }
    }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel);
    video.addEventListener("error", error);
    video.addEventListener("loadeddata", frame);
    video.addEventListener("ended", frame);
    try {
      video.muted = true;
      video.playsInline = true;
      src = URL.createObjectURL(hevcProbeClip());
      video.src = src;
      void video.play().then(frame, (reason: unknown) => {
        if (reason instanceof Error && reason.name === "NotSupportedError")
          finish("failed");
        else cancel();
      });
    } catch {
      cancel();
    }
  });
}

function otherPlayback(video: HTMLVideoElement) {
  const doc = video.ownerDocument;
  if (doc.pictureInPictureElement) return true;
  return Array.from(doc.querySelectorAll("video")).some(
    (other: HTMLVideoElement & { webkitPresentationMode?: string }) =>
      other !== video &&
      ((!other.paused && !other.ended) ||
        other.webkitPresentationMode === "picture-in-picture"),
  );
}

export async function probeHevc(
  video: HTMLVideoElement,
  preview: HTMLCanvasElement,
  signal: AbortSignal,
  check = offerCheck,
): Promise<HevcProbeResult> {
  if (signal.aborted) return { sample: "unknown", offer: "unknown" };
  const pending = new AbortController();
  const cancel = () => pending.abort();
  const timer = setTimeout(cancel, 7000);
  signal.addEventListener("abort", cancel);
  try {
    const [sample, offer] = await Promise.all([
      otherPlayback(video)
        ? ("busy" as const)
        : probeSample(video, preview, pending.signal),
      probeOffer(pending.signal, check),
    ]);
    return { sample, offer };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export function probeAdvice(result: HevcProbeResult, ua: string) {
  const windowsEdge = /Windows/i.test(ua) && /Edg\//.test(ua);
  const extension =
    windowsEdge && result.sample === "failed"
      ? "若样片仍失败，再检查 Windows 的 HEVC 视频扩展是否可用。"
      : "";
  if (result.offer === "unknown")
    return "未能完成直播检测。请保持页面在前台再试，开播可先用 H.264。";
  if (result.offer === "offered") {
    if (result.sample === "busy")
      return "为避免打断播放，已跳过样片。直播能否出画仍需进房确认。";
    if (result.sample !== "decoded")
      return (
        "浏览器提供了 H.265 直播格式，但样片未确认出画。可以进房试播。" +
        extension
      );
    return "样片已出画。直播只检查了本机协商，实际效果请进房确认。";
  }
  const hint =
    result.sample === "decoded"
      ? "能播文件不代表能接收直播。"
      : result.sample === "busy"
        ? "为避免打断播放，已跳过样片。"
        : "";
  let step = "可更新浏览器后再测。";
  if (/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(ua)) {
    step = "可用更新后的 Safari 再测。";
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    step = /Chrome\//i.test(ua)
      ? "请在浏览器设置中开启图形加速并重启，或试用 Safari。"
      : "可更新 macOS 后用 Safari 再测。";
  } else if (/Windows/i.test(ua)) {
    step = windowsEdge
      ? "在 Edge「设置 → 系统和性能」打开图形加速，重启浏览器再测；必要时更新显卡驱动。"
      : "请在浏览器设置中开启图形加速并重启，必要时更新显卡驱动。";
  }
  return hint + step + extension + "仍无法收看时，直播可用 H.264。";
}
