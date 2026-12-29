import { describe, expect, it } from "vitest";
import { changePlayout, supportsPlayout } from "../src/live-playout.js";

function fixture() {
  const receivers = ["video", "audio"].map((kind) => ({
    track: { kind, readyState: "live" },
    jitterBufferTarget: null as null | number,
  }));
  const peer = {
    getReceivers: () => receivers,
  } as unknown as RTCPeerConnection;
  return { peer, receivers };
}

describe("viewer playout preference", () => {
  it("changes both receivers in-place and restores UA-owned defaults", () => {
    const { peer, receivers } = fixture();
    expect(supportsPlayout(peer)).toBe(true);
    expect(changePlayout(peer, "smooth")).toBe(true);
    expect(receivers.map((r) => r.jitterBufferTarget)).toEqual([65, 65]);
    expect(changePlayout(peer, "auto")).toBe(true);
    expect(receivers.map((r) => r.jitterBufferTarget)).toEqual([null, null]);
  });
  it.each(["throws", "ignores"])(
    "restores original values if an audio receiver %s",
    (failure) => {
      const { peer, receivers } = fixture();
      receivers[0]!.jitterBufferTarget = 30;
      Object.defineProperty(receivers[1], "jitterBufferTarget", {
        get() {
          return null;
        },
        set() {
          if (failure === "throws") throw new Error("unsupported");
        },
      });
      expect(changePlayout(peer, "smooth")).toBe(false);
      expect(receivers[0]!.jitterBufferTarget).toBe(30);
    },
  );
  it("does not offer a partial adjustment or create fake receiver properties", () => {
    const { peer, receivers } = fixture();
    Reflect.deleteProperty(receivers[1]!, "jitterBufferTarget");
    expect(supportsPlayout(peer)).toBe(false);
    expect(changePlayout(peer, "smooth")).toBe(false);
    expect("jitterBufferTarget" in receivers[1]!).toBe(false);
    expect(receivers[0]!.jitterBufferTarget).toBe(null);
    receivers.pop();
    expect(supportsPlayout(peer)).toBe(false);
    expect(supportsPlayout(null)).toBe(false);
  });
});
