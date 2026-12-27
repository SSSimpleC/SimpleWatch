export interface SubtitleSelection {
  readonly selected: string;
  readonly failed: string;
}

type Caption = {
  readonly id: string;
  readonly language: string;
  readonly label: string;
};
export interface RoomCaptionChoice {
  readonly seat: string;
  readonly language: string | null;
}

// Earlier uploaders labelled every filename as zh-CN regardless of language.
// Do not guess from a file extension, the title, or a previous film's track ID.
function reliableLanguage(track: Caption): string | undefined {
  const tag = track.language.trim().toLowerCase();
  if (
    !tag ||
    tag === "und" ||
    tag === "mul" ||
    tag === "zxx" ||
    (tag === "zh-cn" && /\.vtt$/i.test(track.label.trim()))
  )
    return;
  return tag;
}

export function rememberSubtitle(
  seat: string,
  tracks: readonly Caption[],
  id: string,
): RoomCaptionChoice | undefined {
  if (!id) return { seat, language: null };
  const selected = tracks.find((track) => track.id === id);
  const language = selected && reliableLanguage(selected);
  return language ? { seat, language } : undefined;
}

export function nextSubtitle(
  seat: string,
  tracks: readonly Caption[],
  choice: RoomCaptionChoice | undefined,
): string | undefined {
  if (!seat || !choice || choice.seat !== seat) return;
  if (choice.language === null) return "";
  const matches = tracks.filter(
    (track) => track.language.trim().toLowerCase() === choice.language,
  );
  if (matches.length === 1 && matches[0] && reliableLanguage(matches[0]))
    return matches[0].id;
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
  let preferred: HTMLTrackElement | undefined;
  let disposed = false;

  function sync() {
    if (disposed || !video.isConnected) return;
    const showing = entries.filter(
      (entry) =>
        entry.parentElement === video && entry.track.mode === "showing",
    );
    const visible =
      preferred && showing.includes(preferred) ? preferred : showing[0];
    // Automatic selection can run after explicit selection as tracks attach.
    // Resolve only collisions; a single choice (including native "off") wins.
    if (showing.length > 1) {
      for (const entry of showing)
        if (entry !== visible) entry.track.mode = "disabled";
    }
    preferred = visible;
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
      preferred = entries.find(
        (entry) =>
          entry.dataset.captionId === id && entry.parentElement === video,
      );
      for (const entry of entries) {
        if (entry.parentElement !== video) continue;
        const show = entry.dataset.captionId === id;
        // A disabled, failed TextTrack won't schedule another load when
        // Chromium sees its src change. Enable it before replacing the URL.
        const retry = show && entry.readyState === entry.ERROR;
        // default is a hint to the browser's automatic selector, not a
        // second channel for changing the currently visible track.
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
