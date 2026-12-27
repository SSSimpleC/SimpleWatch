interface SafariVideo extends HTMLVideoElement {
  readonly webkitPresentationMode?: string;
  webkitSupportsPresentationMode?(mode: "picture-in-picture"): boolean;
  webkitSetPresentationMode?(mode: "picture-in-picture" | "inline"): void;
}

const pip = "picture-in-picture";

export function isProgramInPictureInPicture(video: SafariVideo | null) {
  if (!video) return false;
  const owner = video.ownerDocument.pictureInPictureElement;
  // A previous WebKit mode can remain visible while another video takes over.
  return owner ? owner === video : video.webkitPresentationMode === pip;
}

export function observePictureInPicture(
  video: HTMLVideoElement,
  listener: () => void,
) {
  const events = [
    "enterpictureinpicture",
    "leavepictureinpicture",
    "webkitpresentationmodechanged",
  ];
  for (const event of events) video.addEventListener(event, listener);
  return () => {
    for (const event of events) video.removeEventListener(event, listener);
  };
}

function entryMethod(video: SafariVideo) {
  const doc = video.ownerDocument;
  if (
    !video.readyState ||
    !video.videoWidth ||
    video.disablePictureInPicture ||
    doc.pictureInPictureEnabled === false
  )
    return null;
  if (
    doc.pictureInPictureEnabled &&
    typeof video.requestPictureInPicture === "function" &&
    typeof doc.exitPictureInPicture === "function"
  )
    return "standard";
  try {
    if (
      typeof video.webkitSetPresentationMode === "function" &&
      video.webkitSupportsPresentationMode?.(pip)
    )
      return "webkit";
  } catch {
    // Older Safari may not know the supported modes until metadata arrives.
  }
  return null;
}

async function exitProgram(video: SafariVideo) {
  const doc = video.ownerDocument;
  if (!isProgramInPictureInPicture(video)) return;
  if (
    doc.pictureInPictureElement === video &&
    typeof doc.exitPictureInPicture === "function"
  )
    await doc.exitPictureInPicture();
  else if (video.webkitPresentationMode === pip)
    video.webkitSetPresentationMode?.("inline");
}

// WebKit's void setter can deliver its event even after the UI timed out.
// Keep no React state here and never close a video still attached to a page.
function releaseDetachedWindow(this: SafariVideo) {
  if (!this.isConnected) void exitProgram(this).catch(() => {});
}

function entryFailure(error: unknown) {
  switch (error instanceof Error ? error.name : "") {
    case "InvalidStateError":
      return "请等画面加载后再试。";
    case "NotSupportedError":
      return "当前设备或浏览器不支持此视频的画中画。";
    case "NotAllowedError":
      return "请直接点击画中画按钮重试。";
    case "SecurityError":
      return "浏览器的权限策略禁止了画中画。";
    default:
      return "未能打开画中画，请重试。";
  }
}

export interface PictureInPictureState {
  readonly available: boolean;
  readonly active: boolean;
  readonly pending: boolean;
  readonly notice: string;
}

// Bind to the actual video, not a ref which can already point to the next film.
export function bindPictureInPicture(
  video: SafariVideo,
  render: (state: PictureInPictureState) => void,
) {
  let disposed = false;
  let pending = false;
  let notice = "";
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function refresh() {
    if (disposed) return;
    const active = isProgramInPictureInPicture(video);
    render({
      available: active || !!entryMethod(video),
      active,
      pending,
      notice,
    });
  }
  const stop = observePictureInPicture(video, () => {
    notice = "";
    refresh();
  });
  const mediaEvents = ["loadedmetadata", "resize", "playing", "emptied"];
  for (const event of mediaEvents) video.addEventListener(event, refresh);
  refresh();

  async function toggle(allowEntry = true) {
    if (disposed || pending) return;
    const exiting = isProgramInPictureInPicture(video);
    if (!exiting && !allowEntry) return;
    const method = exiting ? null : entryMethod(video);
    clearTimeout(noticeTimer);
    pending = true;
    notice = "";
    refresh();
    try {
      if (exiting) await exitProgram(video);
      else if (method === "standard") await video.requestPictureInPicture();
      else if (method === "webkit") video.webkitSetPresentationMode?.(pip);
      else notice = "当前视频暂不支持画中画。";
      if (
        isProgramInPictureInPicture(video) === exiting &&
        !notice &&
        !disposed
      ) {
        // The prefixed setter returns void. Wait for the mode change rather
        // than lighting up the button on an unconfirmed or ignored request.
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            unlisten();
            resolve();
          };
          const unlisten = observePictureInPicture(video, done);
          const timer = setTimeout(done, 2500);
        });
        if (isProgramInPictureInPicture(video) === exiting) {
          if (method === "webkit")
            video.addEventListener(
              "webkitpresentationmodechanged",
              releaseDetachedWindow,
              { once: true },
            );
          notice = exiting
            ? "请在画中画窗口中关闭。"
            : "未能打开画中画，请重试。";
        }
      }
    } catch (error) {
      notice = exiting ? "请在画中画窗口中关闭。" : entryFailure(error);
    } finally {
      pending = false;
      // A pending exit can also reject after the old controls unmount.
      if (disposed) await exitProgram(video).catch(() => {});
      if (!disposed && notice)
        noticeTimer = setTimeout(() => {
          notice = "";
          refresh();
        }, 4500);
      refresh();
    }
  }

  return {
    toggle,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(noticeTimer);
      stop();
      for (const event of mediaEvents)
        video.removeEventListener(event, refresh);
      if (!pending) void exitProgram(video).catch(() => {});
    },
  };
}
