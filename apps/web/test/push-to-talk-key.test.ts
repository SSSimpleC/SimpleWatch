import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canStartGlobalPushToTalk } from "../src/voice/push-to-talk-key.js";

// Vitest runs in Node. Model only the two DOM queries used by the shortcut.
class KeyTarget extends EventTarget {
  constructor(readonly selector: string) {
    super();
  }
  matches(list: string) {
    return list.split(",").includes(this.selector);
  }
}

function space(
  overrides: Partial<KeyboardEvent> = {},
  ancestors: string[] = [],
) {
  const target = new KeyTarget("span");
  return {
    code: "Space",
    key: " ",
    target,
    getModifierState: () => false,
    composedPath: () => [
      target,
      ...ancestors.map((name) => new KeyTarget(name)),
      new KeyTarget("body"),
    ],
    ...overrides,
  } as KeyboardEvent;
}

describe("global push-to-talk keydown", () => {
  beforeEach(() => {
    vi.stubGlobal("Element", KeyTarget);
    vi.stubGlobal("document", { querySelector: () => null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a plain Space on the screening surface", () => {
    expect(canStartGlobalPushToTalk(space({}, ["video", "main"]))).toBe(true);
  });

  it.each([
    "a",
    "summary",
    "dialog",
    "input",
    "button",
    "label",
    "textarea",
    "select",
    "video[controls]",
    "audio[controls]",
    "[contenteditable]",
    "[tabindex]",
    '[role~="slider"]',
    '[role~="button"]',
    '[role~="switch"]',
    '[role~="link"]',
    '[role~="textbox"]',
    '[role~="alertdialog"]',
  ])("does not intercept Space inside %s", (owner) => {
    expect(canStartGlobalPushToTalk(space({}, [owner]))).toBe(false);
  });

  it("ignores even a background target while a dialog is open", () => {
    vi.stubGlobal("document", {
      querySelector: (selector: string) => selector.includes("dialog[open]"),
    });
    expect(canStartGlobalPushToTalk(space())).toBe(false);
  });

  it.each([
    { code: "Enter" },
    { key: "Process" },
    { repeat: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { metaKey: true },
    { getModifierState: (modifier: string) => modifier === "AltGraph" },
    { isComposing: true },
    { defaultPrevented: true },
    { target: null },
  ])("does not capture a modified or consumed press (%#)", (event) => {
    expect(canStartGlobalPushToTalk(space(event))).toBe(false);
  });
});
