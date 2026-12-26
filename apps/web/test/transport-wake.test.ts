import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransportWake } from "../src/pages/room/transport-wake.js";

describe("transport wakeups for a paused media element", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("wakes on the shared start between observation ticks and ignores duplicate receipts", () => {
    const tick = vi.fn();
    const wake = new TransportWake(Date.now, tick);
    wake.schedule(750);
    vi.advanceTimersByTime(355);
    wake.schedule(750);
    vi.advanceTimersByTime(394);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);
    wake.schedule(750);
    wake.schedule(Number.NaN);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains distinct rapid targets in sequence but collapses already-due ones after a forward calibration", () => {
    let offset = 0;
    const tick = vi.fn();
    const wake = new TransportWake(() => Date.now() + offset, tick);
    for (const at of [835, 750, 782, 850, 850]) wake.schedule(at);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(751);
    expect(tick).toHaveBeenCalledTimes(1);
    offset = 90;
    wake.recalibrate();
    vi.advanceTimersByTime(0);
    expect(tick).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(9);
    expect(tick).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks before firing if the server clock moved back; never fires after room or film teardown", () => {
    let offset = 0;
    const tick = vi.fn();
    const wake = new TransportWake(() => Date.now() + offset, tick);
    wake.schedule(750.4);
    offset = -16;
    vi.advanceTimersByTime(751);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(tick).toHaveBeenCalledOnce();
    wake.schedule(1000);
    wake.clear();
    vi.advanceTimersByTime(750);
    expect(tick).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
