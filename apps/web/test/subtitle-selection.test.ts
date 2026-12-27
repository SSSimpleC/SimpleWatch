import { describe, expect, it, vi } from "vitest";

import {
  bindSubtitles,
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
