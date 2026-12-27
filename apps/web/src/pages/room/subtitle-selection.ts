export interface SubtitleSelection {
  readonly selected: string;
  readonly failed: string;
}

// Bind to one film's elements. Keep native subtitle choices (including off)
// and never reload the video to recover a failed WebVTT request.
export function bindSubtitles(
  video: HTMLVideoElement,
  render: (state: SubtitleSelection) => void,
) {
  const entries = Array.from(video.querySelectorAll("track"));
  let failed = "";
  let retrying: HTMLTrackElement | undefined;
  let disposed = false;

  function sync() {
    if (disposed || !video.isConnected) return;
    const visible = entries.find(
      (entry) =>
        entry.parentElement === video && entry.track.mode === "showing",
    );
    if (visible) {
      failed = "";
      // A failed track can already be selected before we attach. A new src
      // may still report the previous ERROR until the browser starts loading.
      if (visible.readyState === visible.ERROR && visible !== retrying) {
        failed = visible.dataset.captionId ?? "";
        visible.default = false;
        visible.track.mode = "disabled";
      }
    }
    render({
      selected: failed ? "" : (visible?.dataset.captionId ?? ""),
      failed,
    });
  }

  function settled(event: Event) {
    const entry = event.currentTarget as HTMLTrackElement;
    if (entry.parentElement !== video || entry.track.mode !== "showing") return;
    if (event.type === "error" && entry.readyState !== entry.ERROR) return;
    if (event.type === "load" && entry.readyState !== entry.LOADED) return;
    retrying = undefined;
    sync();
  }

  for (const entry of entries) {
    entry.addEventListener("error", settled);
    entry.addEventListener("load", settled);
  }
  video.textTracks.addEventListener("change", sync);
  sync();

  return {
    select: (id: string) => {
      if (disposed || !video.isConnected) return;
      failed = "";
      retrying = undefined;
      for (const entry of entries) {
        if (entry.parentElement !== video) continue;
        const show = entry.dataset.captionId === id;
        // A disabled, failed TextTrack won't schedule another load when
        // Chromium sees its src change. Enable it before replacing the URL.
        const retry = show && entry.readyState === entry.ERROR;
        entry.default = show;
        entry.track.mode = show ? "showing" : "disabled";
        if (retry) {
          const url = new URL(entry.src);
          const next = Number(url.searchParams.get("retry")) + 1;
          url.searchParams.set("retry", String(next));
          retrying = entry;
          entry.src = url.href;
        }
      }
      sync();
    },
    dispose: () => {
      disposed = true;
      video.textTracks.removeEventListener("change", sync);
      for (const entry of entries) {
        entry.removeEventListener("error", settled);
        entry.removeEventListener("load", settled);
      }
    },
  };
}
