import { privateTabMarked } from "../capture-guard.js";
import type { ShareSource } from "./types.js";

interface TabVideo extends MediaStreamTrack {
  getCaptureHandle(): { handle?: string; origin?: string } | null;
}

// Display capture requires video. These are picker hints, not authorization:
// only the validated audio track can escape this module.
const captureOptions = {
  audio: {
    channelCount: { ideal: 2 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    suppressLocalAudioPlayback: false,
    restrictOwnAudio: true,
  },
  selfBrowserSurface: "exclude",
  surfaceSwitching: "exclude",
  monitorTypeSurfaces: "exclude",
  systemAudio: "exclude",
} as const;

export function supportsTabAudio(): boolean {
  return (
    privateTabMarked &&
    window.isSecureContext &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
    typeof navigator.userActivation?.isActive === "boolean"
  );
}

/** Prefer application capture on supported desktop platforms. A UA is a UI hint,
 * not proof of isolation: always validate the actual result below. */
export function supportsApplicationAudio(): boolean {
  if (!supportsTabAudio()) return false;
  const ua = navigator.userAgent ?? "";
  return (
    /\b(?:Chrome|Chromium)\//.test(ua) &&
    /\b(?:Windows NT|Macintosh)\b/.test(ua) &&
    !/Mobile|Android|iPhone|iPad/.test(ua)
  );
}

const errors = {
  unsupported: "请使用支持共享音频的桌面版 Chrome 或 Edge。",
  gesture: "请点击共享按钮，选择应用窗口或网页标签页。",
  cancelled: "已取消共享或未授权。",
  surface: "只能选择应用窗口或网页标签页，不能共享整个屏幕。",
  private: "不能共享 SimpleWatch 页面，请选择其他播放标签页。",
  missing: "请选择一个应用窗口或网页标签页，并勾选共享音频。",
  interrupted: "音频采集已中断，请重新选择。",
  failed: "未能共享音频，请检查浏览器和系统权限后重试。",
  system: "不能共享整机声音，请改选应用音频或独立播放标签页。",
  unverified: "无法确认是应用专用音频，请改用独立播放标签页。",
  tabUnverified:
    "无法确认是标签页专用音频，请用桌面 Chrome 或 Edge 选择独立标签页。",
  stereo: "音源未提供可验证的双声道音频，请选择立体声音源。",
} as const;

class TabAudioError extends Error {
  constructor(reason: keyof typeof errors) {
    super(errors[reason]);
  }
}

// Never surface a browser/SDK exception, a tab title or a permission detail.
export function tabAudioErrorMessage(error: unknown): string {
  return error instanceof TabAudioError ? error.message : errors.failed;
}

function identifySource(video: MediaStreamTrack): ShareSource {
  if (video.readyState !== "live" || !video.enabled)
    throw new TabAudioError("interrupted");
  const surface = video.getSettings().displaySurface;
  if (surface === "window") return "application";
  if (surface !== "browser") throw new TabAudioError("surface");
  const tab = video as TabVideo;
  if (typeof tab.getCaptureHandle !== "function")
    throw new TabAudioError("tabUnverified");
  const handle = tab.getCaptureHandle();
  if (
    handle?.handle === "simplewatch-room" ||
    handle?.origin === location.origin
  )
    throw new TabAudioError("private");
  return "tab";
}

/** A window picture doesn't prove audio isolation. Chromium may fall back
 * to "System Audio" despite windowAudio=window (change 7c065912). Accept
 * only known source/label pairs. Application audio can include other windows
 * of the same app. Neither a muted track nor silent samples mean it ended. */
export function validateChannelAudio(
  audio: MediaStreamTrack,
  source: ShareSource,
) {
  if (audio.kind !== "audio" || audio.readyState !== "live" || !audio.enabled)
    throw new TabAudioError("interrupted");
  if (audio.label === "System Audio") throw new TabAudioError("system");
  if (source === "application") {
    if (audio.label !== "Application Audio")
      throw new TabAudioError("unverified");
  } else if (audio.label !== "Tab audio")
    throw new TabAudioError("tabUnverified");
  if (audio.getSettings().channelCount !== 2) throw new TabAudioError("stereo");
}

/** Invoke directly from the click. No closure retains the stream or picture.
 * Once video is stopped, navigation within a tab cannot be identified by
 * Capture Handle; choose a dedicated playback tab. */
export async function captureChannelAudio(signal: AbortSignal) {
  if (signal.aborted) throw new TabAudioError("cancelled");
  if (!supportsTabAudio()) throw new TabAudioError("unsupported");
  if (!navigator.userActivation.isActive) throw new TabAudioError("gesture");

  const preferWindow = supportsApplicationAudio();
  let stream: MediaStream;
  try {
    const options = {
      ...captureOptions,
      video: {
        displaySurface: preferWindow ? "window" : "browser",
        frameRate: { ideal: 1 },
      },
      windowAudio: preferWindow ? "window" : "exclude",
    } as const;
    stream = await navigator.mediaDevices.getDisplayMedia(options);
  } catch (error) {
    if (
      error instanceof Error &&
      ["AbortError", "NotAllowedError"].includes(error.name)
    )
      throw new TabAudioError("cancelled");
    throw new TabAudioError("failed");
  }

  const tracks = stream.getTracks();
  try {
    // A browser-owned picker can resolve even after logout or takeover.
    if (signal.aborted) throw new TabAudioError("cancelled");
    const video = tracks.find((track) => track.kind === "video");
    const audio = tracks.find((track) => track.kind === "audio");
    if (!video) throw new TabAudioError("missing");
    const source = identifySource(video);
    video.stop();
    if (signal.aborted) throw new TabAudioError("cancelled");
    if (video.readyState !== "ended") throw new TabAudioError("interrupted");
    if (!audio || tracks.length !== 2) throw new TabAudioError("missing");
    validateChannelAudio(audio, source);
    signal.addEventListener("abort", () => audio.stop(), { once: true });
    return { audio, source };
  } catch (error) {
    for (const track of tracks) {
      if (track.readyState !== "ended") track.stop();
    }
    throw error instanceof TabAudioError ? error : new TabAudioError("failed");
  }
}
