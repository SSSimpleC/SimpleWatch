import { privateTabMarked } from "../capture-guard.js";
import type { ShareSource } from "./types.js";

interface TabVideo extends MediaStreamTrack {
  getCaptureHandle(): { handle?: string; origin?: string } | null;
}

// Display capture requires video. These are picker hints, not authorization:
// only the validated audio track can escape this module.
const tabAudioOptions = {
  video: { displaySurface: "browser", frameRate: { ideal: 1 } },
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
  windowAudio: "exclude",
} as const;

export function supportsTabAudio(): boolean {
  return (
    privateTabMarked &&
    window.isSecureContext &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
    typeof navigator.userActivation?.isActive === "boolean"
  );
}

/** Only offer this experiment on desktop Chromium. A UA is a UI hint,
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
  unsupported: "请使用支持共享标签页声音的桌面版 Chrome 或 Edge。",
  gesture: "请点击共享按钮，选择另一个播放声音的标签页。",
  cancelled: "已取消共享或未授权，请重新选择标签页。",
  surface: "只能选择浏览器标签页，不能共享窗口或整个屏幕。",
  private: "不能共享 SimpleWatch 页面，请选择其他播放标签页。",
  missing: "请只选择一个播放标签页，并勾选共享标签页音频。",
  interrupted: "标签页声音已中断，请重新选择。",
  failed: "未能共享标签页声音，请检查浏览器权限后重试。",
  appUnavailable:
    "应用声音试用需要较新的 macOS 或 Windows 桌面版 Chrome / Edge。",
  appSelection:
    "请选择播放器的应用窗口，并勾选应用音频。没有此选项时请改用网页标签页。",
  system: "浏览器提供的是整机声音，已停止采集。请改用独立播放标签页。",
  unverified: "无法确认是应用音频，已停止采集。请改用独立播放标签页。",
  tabUnverified:
    "无法确认是标签页专用音频，已停止采集。请用桌面 Chrome / Edge 选独立标签页。",
  appFailed: "无法采集应用声音，请检查浏览器和系统权限，或改用标签页。",
} as const;

class TabAudioError extends Error {
  constructor(readonly reason: keyof typeof errors) {
    super(errors[reason]);
  }
}

// Never surface a browser/SDK exception, a tab title or a permission detail.
export function tabAudioErrorMessage(
  error: unknown,
  source: ShareSource = "tab",
): string {
  if (source === "application") {
    if (!(error instanceof TabAudioError)) return errors.appFailed;
    if (error.reason === "cancelled") return "已取消或未授权。未共享应用声音。";
    if (error.reason === "gesture") return "请点击选择应用窗口，再由系统授权。";
    if (error.reason === "interrupted") return "采集中断，未共享应用声音。";
  }
  return error instanceof TabAudioError ? errors[error.reason] : errors.failed;
}

function validateSource(video: MediaStreamTrack): void {
  const tab = video as TabVideo;
  if (
    video.readyState !== "live" ||
    !video.enabled ||
    video.getSettings().displaySurface !== "browser" ||
    typeof tab.getCaptureHandle !== "function"
  )
    throw new TabAudioError("surface");
  const handle = tab.getCaptureHandle();
  if (
    handle?.handle === "simplewatch-room" ||
    handle?.origin === location.origin
  )
    throw new TabAudioError("private");
}

// Bind only the audio track. No closure retains the selection stream or video.
function bindLifetime(audio: MediaStreamTrack, signal: AbortSignal) {
  const stop = () => audio.stop();
  signal.addEventListener("abort", stop, { once: true });
  audio.addEventListener("mute", stop, { once: true, signal });
}

/** Invoke directly from the click. Owner aborts on release and listens for
 * mute/ended. Once video is stopped, a navigation inside the chosen tab
 * cannot be identified by Capture Handle; use a dedicated playback tab. */
export async function captureTabAudio(signal: AbortSignal) {
  return captureAudio(signal, "tab");
}

export async function captureApplicationAudio(signal: AbortSignal) {
  if (!supportsApplicationAudio()) throw new TabAudioError("appUnavailable");
  return captureAudio(signal, "application");
}

/** Chromium can fall back to "System Audio" even for windowAudio=window.
 * Its current application-loopback branch uses this exact audio device name
 * (Chromium change 7c065912). No fuzzy matches, no display titles or locale
 * guesses. This is application scope, not isolation of one window. */
export function isApplicationAudio(audio: MediaStreamTrack) {
  return audio.kind === "audio" && audio.label === "Application Audio";
}

async function captureAudio(
  signal: AbortSignal,
  source: ShareSource,
): Promise<MediaStreamTrack> {
  if (signal.aborted) throw new TabAudioError("cancelled");
  if (!supportsTabAudio()) throw new TabAudioError("unsupported");
  if (!navigator.userActivation.isActive) throw new TabAudioError("gesture");

  const application = source === "application";
  const options = application
    ? ({
        ...tabAudioOptions,
        video: { ...tabAudioOptions.video, displaySurface: "window" },
        windowAudio: "window",
      } as const)
    : tabAudioOptions;
  const failure = application ? "appFailed" : "failed";
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(options);
  } catch (error) {
    if (
      error instanceof Error &&
      ["AbortError", "NotAllowedError"].includes(error.name)
    )
      throw new TabAudioError("cancelled");
    throw new TabAudioError(failure);
  }

  const tracks = stream.getTracks();
  try {
    // A browser-owned picker can resolve even after logout or takeover.
    if (signal.aborted) throw new TabAudioError("cancelled");
    const video = tracks.find((track) => track.kind === "video");
    const audio = tracks.find((track) => track.kind === "audio");
    if (!audio || !video || tracks.length !== 2)
      throw new TabAudioError(application ? "appSelection" : "missing");
    if (application) {
      if (
        video.readyState !== "live" ||
        !video.enabled ||
        video.getSettings().displaySurface !== "window"
      )
        throw new TabAudioError("appSelection");
      if (audio.label === "System Audio") throw new TabAudioError("system");
      if (!isApplicationAudio(audio)) throw new TabAudioError("unverified");
    } else {
      validateSource(video);
      // DisplaySurface describes the picture, not necessarily the audio.
      if (audio.label !== "Tab audio") throw new TabAudioError("tabUnverified");
    }
    video.stop();
    if (signal.aborted) throw new TabAudioError("cancelled");
    if (
      video.readyState !== "ended" ||
      audio.readyState !== "live" ||
      !audio.enabled ||
      audio.muted
    )
      throw new TabAudioError("interrupted");
    bindLifetime(audio, signal);
    return audio;
  } catch (error) {
    for (const track of tracks) {
      if (track.readyState !== "ended") track.stop();
    }
    throw error instanceof TabAudioError ? error : new TabAudioError(failure);
  }
}
