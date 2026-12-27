import { useEffect, useRef, useState, type RefObject } from "react";

interface ChromeOptions {
  readonly roomId: string;
  readonly screenRef: RefObject<HTMLElement | null>;
  readonly active: boolean;
  readonly autoHide: boolean;
  readonly manualHide: boolean;
  readonly canControl: boolean;
  readonly keyToTalk: boolean;
  readonly onTogglePlayback: () => void;
  readonly onSkip: (delta: number) => void;
}

// View state only. Never recreate a media element to enter or leave full screen.
export function useScreenChrome(options: ChromeOptions) {
  const { screenRef, active, autoHide, manualHide, roomId } = options;
  const latest = useRef(options);
  latest.current = options;
  const [theater, setTheater] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [notice, setNotice] = useState("");

  function toggleTheater() {
    setNotice("");
    if (document.fullscreenElement === screenRef.current && screenRef.current) {
      const root = screenRef.current;
      void document.exitFullscreen().then(
        () => {
          if (screenRef.current === root && latest.current.active)
            setTheater(true);
        },
        () => setNotice("请先退出系统全屏"),
      );
    } else setTheater((current) => !current);
  }

  async function toggleFullscreen() {
    const root = screenRef.current;
    if (!root) return;
    setNotice("");
    if (document.fullscreenElement === root) {
      try {
        await document.exitFullscreen();
      } catch {
        setNotice("请使用系统全屏按钮退出");
      }
      return;
    }
    try {
      await root.requestFullscreen();
      setTheater(false);
    } catch {
      // iPhone and restricted embedders may only support native VIDEO
      // fullscreen. That path drops room controls, so use the web stage.
      if (screenRef.current !== root || !latest.current.active) return;
      setTheater(true);
      setNotice("系统全屏不可用，已切换到网页全屏");
    }
  }

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(""), 3500);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    setTheater(false);
    setNotice("");
    const root = screenRef.current;
    const update = () =>
      setFullscreen(Boolean(root && document.fullscreenElement === root));
    update();
    document.addEventListener("fullscreenchange", update);
    return () => {
      document.removeEventListener("fullscreenchange", update);
      if (root && document.fullscreenElement === root)
        void document.exitFullscreen().catch(() => undefined);
    };
  }, [roomId, active, screenRef]);

  useEffect(() => {
    if (!active) return;
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        document.querySelector("dialog[open]")
      )
        return;
      if (event.key === "Escape" && theater) {
        event.preventDefault();
        setTheater(false);
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest(
          "input, textarea, select, button, a, summary, video[controls], [contenteditable], [role=slider]",
        )
      )
        return;
      if (event.repeat) return;
      if (event.code === "KeyF") {
        event.preventDefault();
        void toggleFullscreen();
      }
      if (!latest.current.canControl) return;
      if (event.code === "Space" && !latest.current.keyToTalk) {
        event.preventDefault();
        latest.current.onTogglePlayback();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        latest.current.onSkip(event.key === "ArrowLeft" ? -10 : 10);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [active, theater]);

  useEffect(() => {
    const root = screenRef.current;
    if (
      !root ||
      !active ||
      !(theater || fullscreen) ||
      !(autoHide || manualHide)
    )
      return;
    let timer = 0;
    let held = false;
    let tap: {
      id: number;
      x: number;
      y: number;
      at: number;
      canHide: boolean;
    } | null = null;
    // Mouse movement must not rerender the video tree. Use a single DOM flag
    // and only for the immersive stage, never for inline, inspectable controls.
    const hide = () => {
      if (
        held ||
        root.querySelector(
          "dialog[open], :focus-visible, .room-transport:active, .room-volume[data-expanded=true], .dock-control[data-expanded=true], .seat-dock-content, .seat-mixer, .room-subtitle-notice, .room-pip[aria-busy=true], .room-pip-notice",
        )
      ) {
        if (autoHide) timer = window.setTimeout(hide, 1000);
        return;
      }
      // A pointer click can leave focus on a now invisible mic or skip
      // button. Never let Space activate it after the overlay fades.
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        root.contains(focused) &&
        focused.closest(".room-transport, .audience-panel, .screen-meta")
      )
        focused.blur();
      root.dataset.controls = "hidden";
    };
    const show = () => {
      if (root.dataset.controls) delete root.dataset.controls;
      window.clearTimeout(timer);
      if (autoHide) timer = window.setTimeout(hide, 3100);
    };
    const down = (event: PointerEvent) => {
      tap =
        event.isPrimary &&
        event.button === 0 &&
        event.target instanceof Element &&
        event.target.matches(
          ".room-picture, .room-picture > video:not([controls])",
        )
          ? {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              at: event.timeStamp,
              canHide: !root.dataset.controls,
            }
          : null;
      held = true;
      show();
    };
    const up = (event: Event) => {
      held = false;
      const start = tap;
      tap = null;
      if (
        event.type === "pointerup" &&
        event instanceof PointerEvent &&
        start?.canHide &&
        start.id === event.pointerId &&
        event.timeStamp - start.at < 360 &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8
      ) {
        window.clearTimeout(timer);
        hide();
        return;
      }
      show();
    };
    show();
    root.addEventListener("pointermove", show, { passive: true });
    root.addEventListener("pointerdown", down, { passive: true });
    root.addEventListener("focusin", show);
    window.addEventListener("keydown", show);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("blur", up);
    return () => {
      window.clearTimeout(timer);
      delete root.dataset.controls;
      root.removeEventListener("pointermove", show);
      root.removeEventListener("pointerdown", down);
      root.removeEventListener("focusin", show);
      window.removeEventListener("keydown", show);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("blur", up);
    };
  }, [active, autoHide, manualHide, fullscreen, theater, screenRef]);

  return { theater, fullscreen, notice, toggleTheater, toggleFullscreen };
}
