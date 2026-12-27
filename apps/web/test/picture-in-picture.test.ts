import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bindPictureInPicture,
  isProgramInPictureInPicture,
  observePictureInPicture,
  type PictureInPictureState,
} from "../src/pages/room/picture-in-picture.js";
import { bindPipPlayback } from "../src/pages/room/pip-playback.js";

function fixture(standard = true) {
  const doc = {
    pictureInPictureEnabled: standard ? true : undefined,
    pictureInPictureElement: null as HTMLVideoElement | null,
    exitPictureInPicture: vi.fn(() => {
      doc.pictureInPictureElement = null;
      source.dispatchEvent(new Event("leavepictureinpicture"));
      return Promise.resolve();
    }),
  };
  const source = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    isConnected: true,
    readyState: 4,
    videoWidth: 1920,
    disablePictureInPicture: false,
    requestPictureInPicture: vi.fn(() => {
      doc.pictureInPictureElement = video;
      source.dispatchEvent(new Event("enterpictureinpicture"));
      return Promise.resolve();
    }),
    webkitSupportsPresentationMode: vi.fn(() => true),
    webkitPresentationMode: "inline",
    webkitSetPresentationMode: vi.fn((mode: string) => {
      source.webkitPresentationMode = mode;
      source.dispatchEvent(new Event("webkitpresentationmodechanged"));
    }),
  });
  const video = source as unknown as HTMLVideoElement;
  const render = vi.fn<(state: PictureInPictureState) => void>();
  const control = bindPictureInPicture(video, render);
  return {
    ...control,
    source,
    video,
    doc,
    render,
    state: () => render.mock.calls.at(-1)?.[0],
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("program video picture-in-picture", () => {
  it.each([true, false])(
    "only accepts explicit system play/pause for the current owner (standard: %s)",
    async (standard) => {
      const f = fixture(standard);
      const handlers = new Map<string, () => void>();
      const session = {
        setActionHandler: (action: string, fn: (() => void) | null) => {
          if (fn) handlers.set(action, fn);
          else handlers.delete(action);
        },
      } as unknown as MediaSession;
      const run = vi.fn();
      const stop = bindPipPlayback(f.video, session, run);
      expect(handlers.size).toBe(0);
      await f.toggle();
      const pause = handlers.get("pause")!;
      f.source.dispatchEvent(new Event("pause"));
      expect(run).not.toHaveBeenCalled();
      pause();
      expect(run).toHaveBeenCalledWith("pause");
      await f.toggle();
      expect(handlers.size).toBe(0);
      await f.toggle();
      pause();
      expect(run).toHaveBeenCalledOnce();
      handlers.get("play")!();
      expect(run).toHaveBeenLastCalledWith("play");
      f.source.isConnected = false;
      handlers.get("pause")!();
      expect(run).toHaveBeenCalledTimes(2);
      stop();
      expect(handlers.size).toBe(0);
      f.dispose();
    },
  );
  it("releases a half-configured, partially supported MediaSession", async () => {
    const f = fixture();
    const setter = vi.fn((action: string) => {
      if (action === "pause") throw Error("unsupported");
    });
    const release = bindPipPlayback(
      f.video,
      { setActionHandler: setter } as unknown as MediaSession,
      vi.fn(),
    );
    await f.toggle();
    expect(setter).toHaveBeenLastCalledWith("play", null);
    expect(f.state()?.active).toBe(true);
    release();
    f.dispose();
  });
  it("prefers standard controls, reflects system changes, and detaches listeners", async () => {
    const { video, doc, source, toggle, state, render, dispose } = fixture();
    const changed = vi.fn();
    const stop = observePictureInPicture(video, changed);
    expect(isProgramInPictureInPicture(null)).toBe(false);
    await toggle();
    expect(state()).toMatchObject({ active: true, pending: false });
    expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
    await toggle();
    expect(doc.exitPictureInPicture).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    await source.requestPictureInPicture();
    expect(state()?.active).toBe(true);
    await doc.exitPictureInPicture();
    expect(state()?.active).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    dispose();
    render.mockClear();
    source.dispatchEvent(new Event("resize"));
    source.dispatchEvent(new Event("enterpictureinpicture"));
    expect(render).not.toHaveBeenCalled();
  });

  it("rechecks live video readiness, disabled policy and WebKit support", () => {
    const { doc, source, state, dispose } = fixture(false);
    source.videoWidth = 0;
    source.dispatchEvent(new Event("emptied"));
    expect(state()?.available).toBe(false);
    source.videoWidth = 1280;
    source.dispatchEvent(new Event("resize"));
    expect(state()?.available).toBe(true);
    source.disablePictureInPicture = true;
    source.dispatchEvent(new Event("loadedmetadata"));
    expect(state()?.available).toBe(false);
    source.disablePictureInPicture = false;
    doc.pictureInPictureEnabled = false;
    source.dispatchEvent(new Event("playing"));
    expect(state()?.available).toBe(false);
    doc.pictureInPictureEnabled = undefined;
    source.webkitSupportsPresentationMode.mockReturnValue(false);
    source.dispatchEvent(new Event("playing"));
    expect(state()?.available).toBe(false);
    dispose();
  });

  it("restores only the Safari presentation mode for its own video", async () => {
    const { video, source, toggle, state, dispose } = fixture(false);
    await toggle();
    expect(isProgramInPictureInPicture(video)).toBe(true);
    expect(source.webkitSetPresentationMode).toHaveBeenCalledWith(
      "picture-in-picture",
    );
    source.webkitSetPresentationMode("fullscreen");
    expect(state()?.active).toBe(false);
    await toggle();
    await toggle();
    expect(source.webkitPresentationMode).toBe("inline");
    await toggle();
    dispose();
    expect(source.webkitPresentationMode).toBe("inline");
    expect(source.requestPictureInPicture).not.toHaveBeenCalled();
  });

  it("reports a blocked request without bypassing it via WebKit", async () => {
    const { source, toggle, state, dispose } = fixture();
    source.requestPictureInPicture.mockRejectedValueOnce(
      new DOMException("blocked", "SecurityError"),
    );
    await toggle();
    expect(state()).toMatchObject({
      active: false,
      pending: false,
    });
    expect(state()?.notice).toContain("权限");
    expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
    await toggle();
    expect(state()?.notice).toBe("");
    dispose();
  });

  it.each([
    ["InvalidStateError", "加载"],
    ["NotSupportedError", "不支持"],
    ["NotAllowedError", "点击"],
    ["AbortError", "重试"],
  ])("distinguishes %s from a policy denial", async (name, hint) => {
    const { source, toggle, state, dispose } = fixture();
    source.requestPictureInPicture.mockRejectedValueOnce(
      new DOMException("failed", name),
    );
    await toggle();
    expect(state()?.notice).toContain(hint);
    expect(state()?.notice).not.toContain("权限");
    expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
    dispose();
  });

  it.each([true, false])(
    "allows exit but not entry before program unlock (standard: %s)",
    async (standard) => {
      const { source, toggle, state, dispose } = fixture(standard);
      await toggle(false);
      expect(source.requestPictureInPicture).not.toHaveBeenCalled();
      expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
      await toggle(true);
      expect(state()?.active).toBe(true);
      await toggle(false);
      expect(state()?.active).toBe(false);
      dispose();
    },
  );

  it.each([true, false])(
    "retries a rejected exit on dispose only for the original owner (same: %s)",
    async (same) => {
      const { source, doc, toggle, render, dispose } = fixture();
      await toggle();
      doc.exitPictureInPicture.mockRejectedValueOnce(new Error("interrupted"));
      const pending = toggle();
      dispose();
      dispose();
      render.mockClear();
      if (!same) {
        source.webkitPresentationMode = "picture-in-picture";
        doc.pictureInPictureElement = {} as HTMLVideoElement;
      }
      await pending;
      expect(doc.exitPictureInPicture).toHaveBeenCalledTimes(same ? 2 : 1);
      expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    },
  );

  it("does not bypass an explicit document denial via WebKit", async () => {
    const { doc, source, toggle, state, dispose } = fixture();
    doc.pictureInPictureEnabled = false;
    await toggle();
    expect(state()?.available).toBe(false);
    expect(source.requestPictureInPicture).not.toHaveBeenCalled();
    expect(source.webkitSetPresentationMode).not.toHaveBeenCalled();
    dispose();
  });

  it("rejects an ignored Safari toggle without claiming a window was opened", async () => {
    vi.useFakeTimers();
    const { source, toggle, state, dispose } = fixture(false);
    source.webkitSetPresentationMode.mockImplementationOnce(() => {});
    const pending = toggle();
    expect(state()).toMatchObject({ active: false, pending: true });
    await vi.advanceTimersByTimeAsync(2500);
    await pending;
    expect(state()?.notice).toContain("重试");
    await vi.advanceTimersByTimeAsync(4500);
    expect(state()).toMatchObject({
      active: false,
      pending: false,
      notice: "",
    });
    dispose();
  });

  it("releases a late Safari window after switching programs", async () => {
    const { source, toggle, render, dispose } = fixture(false);
    source.webkitSetPresentationMode.mockImplementationOnce(() => {});
    const pending = toggle();
    dispose();
    render.mockClear();
    source.webkitSetPresentationMode("picture-in-picture");
    await pending;
    expect(source.webkitPresentationMode).toBe("inline");
    expect(render).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "only closes Safari's delayed window for a detached video (attached: %s)",
    async (attached) => {
      vi.useFakeTimers();
      const { source, toggle, dispose } = fixture(false);
      source.webkitSetPresentationMode.mockImplementationOnce(() => {});
      const request = toggle();
      await vi.advanceTimersByTimeAsync(2500);
      await request;
      source.isConnected = attached;
      if (!attached) dispose();
      source.webkitSetPresentationMode("picture-in-picture");
      expect(source.webkitPresentationMode).toBe(
        attached ? "picture-in-picture" : "inline",
      );
      dispose();
    },
  );

  it.each([true, false])(
    "releases late standard requests only for the original video (same: %s)",
    async (same) => {
      const { video, source, doc, toggle, render, dispose } = fixture();
      let complete!: () => void;
      const request = new Promise<void>((resolve) => {
        complete = resolve;
      });
      source.requestPictureInPicture.mockReturnValueOnce(request);
      const pending = toggle();
      await toggle();
      expect(source.requestPictureInPicture).toHaveBeenCalledOnce();
      dispose();
      render.mockClear();
      doc.pictureInPictureElement = same ? video : ({} as HTMLVideoElement);
      complete();
      await pending;
      expect(doc.exitPictureInPicture).toHaveBeenCalledTimes(same ? 1 : 0);
      expect(render).not.toHaveBeenCalled();
    },
  );
});
