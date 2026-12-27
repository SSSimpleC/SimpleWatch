import { describe, expect, it, vi } from "vitest";

import {
  bindSubtitles,
  nextSubtitle,
  rememberSubtitle,
  type SubtitleSelection,
} from "../src/pages/room/subtitle-selection.js";

function fixture() {
  const video = {
    isConnected: true,
    textTracks: new EventTarget(),
    currentTime: 42,
    load: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    querySelectorAll: (): EventTarget[] => [zh, en],
  };
  const create = (id: string) =>
    Object.assign(new EventTarget(), {
      parentElement: video,
      dataset: { captionId: id },
      track: { mode: "disabled" },
      src: "https://example.test/api/v1/subtitles/" + id,
      default: false,
      readyState: 0,
      LOADED: 2,
      ERROR: 3,
    });
  const zh = create("zh");
  const en = create("en");
  const render = vi.fn<(state: SubtitleSelection) => void>();
  const bind = () =>
    bindSubtitles(video as unknown as HTMLVideoElement, render);
  return {
    bind,
    video,
    zh,
    en,
    render,
    state: () => render.mock.calls.at(-1)?.[0],
  };
}

describe("room subtitle selection", () => {
  it("carries only a deliberate, unambiguous language or off within this seat", () => {
    const english = { id: "old-en", language: "en", label: "English" };
    const next = { ...english, id: "new-en", language: "EN" };
    const chinese = { id: "cn", language: "zh-CN", label: "简体中文" };
    const saved = rememberSubtitle("seat", [english, chinese], english.id);
    expect(nextSubtitle("seat", [chinese, next], saved)).toBe(next.id);
    expect(nextSubtitle("seat", [next, english], saved)).toBeUndefined();
    expect(nextSubtitle("seat", [chinese], saved)).toBeUndefined();
    expect(
      nextSubtitle("seat", [{ ...next, language: "en-US" }], saved),
    ).toBeUndefined();
    expect(nextSubtitle("other", [next], saved)).toBeUndefined();
    expect(
      nextSubtitle("seat", [next], rememberSubtitle("seat", [english], "")),
    ).toBe("");
    expect(
      rememberSubtitle("seat", [{ ...english, language: "und" }], english.id),
    ).toBeUndefined();
    const legacy = { ...chinese, label: "movie.eng.VTT" };
    expect(rememberSubtitle("seat", [legacy], legacy.id)).toBeUndefined();
    expect(
      nextSubtitle(
        "seat",
        [legacy],
        rememberSubtitle("seat", [chinese], chinese.id),
      ),
    ).toBeUndefined();
  });
  it("retries only the chosen subtitle, even after multiple failures", () => {
    const { bind, zh, en, video, state } = fixture();
    const { select } = bind();
    expect(state()).toEqual({ selected: "", failed: "" });
    select("zh");
    const initial = zh.src;
    for (const attempt of [1, 2]) {
      zh.readyState = zh.ERROR;
      zh.dispatchEvent(new Event("error"));
      video.textTracks.dispatchEvent(new Event("change"));
      expect(state()).toEqual({ selected: "", failed: "zh" });
      expect(zh.track.mode).toBe("disabled");
      expect(zh.default).toBe(false);
      select("zh");
      video.textTracks.dispatchEvent(new Event("change"));
      expect(state()).toEqual({ selected: "zh", failed: "" });
      expect(zh.src).toBe(initial + "?retry=" + attempt);
    }
    zh.readyState = zh.LOADED;
    zh.dispatchEvent(new Event("load"));
    zh.dispatchEvent(new Event("error")); // late event from the old URL
    expect(state()).toEqual({ selected: "zh", failed: "" });
    expect(zh.track.mode).toBe("showing");
    expect(en.src).toBe("https://example.test/api/v1/subtitles/en");
    expect(video.currentTime).toBe(42);
    expect(video.load).not.toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
    expect(video.pause).not.toHaveBeenCalled();
  });

  it("keeps a new selection or an explicit off when old requests settle", () => {
    const { bind, zh, en, state } = fixture();
    const { select } = bind();
    select("zh");
    select("en");
    zh.readyState = zh.ERROR;
    zh.dispatchEvent(new Event("error"));
    expect(state()).toEqual({ selected: "en", failed: "" });
    select("");
    en.readyState = en.ERROR;
    en.dispatchEvent(new Event("error"));
    expect(state()).toEqual({ selected: "", failed: "" });
    select("zh");
    expect(zh.src).toContain("?retry=1");
  });

  it("resolves a late native collision without fighting a later native choice", () => {
    const { bind, zh, en, video, state } = fixture();
    bind().select("en");
    expect(en.default).toBe(false);
    zh.track.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(zh.track.mode).toBe("disabled");
    expect(state()?.selected).toBe("en");
    en.track.mode = "disabled";
    zh.track.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(state()?.selected).toBe("zh");
  });

  it("recognizes a pre-existing failure and listens to native track changes", () => {
    const { bind, video, zh, en, state } = fixture();
    zh.track.mode = "showing";
    zh.readyState = zh.ERROR;
    const { select } = bind();
    expect(state()).toEqual({ selected: "", failed: "zh" });
    select("");
    expect(state()).toEqual({ selected: "", failed: "" });
    en.track.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(state()).toEqual({ selected: "en", failed: "" });
  });

  it("ignores detached films and disposes track and native menu listeners", () => {
    const { bind, video, zh, render } = fixture();
    const { select, dispose } = bind();
    select("zh");
    render.mockClear();
    video.isConnected = false;
    zh.readyState = zh.ERROR;
    zh.dispatchEvent(new Event("error"));
    dispose();
    video.isConnected = true;
    select("zh");
    zh.dispatchEvent(new Event("error"));
    video.textTracks.dispatchEvent(new Event("change"));
    expect(render).not.toHaveBeenCalled();
    expect(zh.track.mode).toBe("showing");
  });
});
