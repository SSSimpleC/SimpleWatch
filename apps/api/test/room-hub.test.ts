import { afterEach, describe, expect, it, vi } from "vitest";
import { playbackStatusSummarySchema } from "@simplewatch/contracts";

import { RoomHub } from "../src/room-hub.js";

const hubs: RoomHub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose();
});

function createHub() {
  const hub = new RoomHub();
  hubs.push(hub);
  return hub;
}

function socket() {
  return { readyState: 1, close: vi.fn(), send: vi.fn() };
}

function access(authorize: () => boolean) {
  return { role: "member" as const, nickname: "Viewer", authorize };
}

describe("RoomHub broadcast authorization", () => {
  it("sends studio invalidation hints only to a current Host, never viewers or unidentified sessions", () => {
    const hub = createHub();
    const [host, viewer, unknown, expired] = [
      socket(),
      socket(),
      socket(),
      socket(),
    ] as const;
    hub.add("room", "host", host, { ...access(() => true), role: "host" });
    hub.add(
      "room",
      "viewer",
      viewer,
      access(() => true),
    );
    hub.add("room", "unknown", unknown);
    hub.add("room", "revoked-host", expired, {
      ...access(() => false),
      role: "host",
    });
    hub.broadcast("room", { type: "library.changed", payload: {} }, "host");
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(viewer.send).not.toHaveBeenCalled();
    expect(unknown.send).not.toHaveBeenCalled();
    expect(expired.send).not.toHaveBeenCalled();
    expect(expired.close).toHaveBeenCalledTimes(1);
  });
  it("keeps the previous host's strict liveStats and report shapes intact", () => {
    const hub = createHub();
    const host = socket();
    hub.add("room", "host", host, { ...access(() => true), role: "host" });
    const report = {
      mode: "live",
      revision: 1,
      state: "playing",
      positionSec: null,
    } as const;
    const stats = {
      bitrateMbps: 4,
      audioKbps: 192,
      packetLossPercent: 0,
      decodedFps: 24,
      freezes: 0,
      jitterBufferMs: 100,
    };
    const livePipeline = { receivedFps: 24, minimumBufferMs: null };
    hub.recordPlaybackStatus(
      "room",
      "c48a185e-264f-40a9-9f4a-9d1d0186227d",
      { ...report, liveStats: { ...stats, ...livePipeline } },
      access(() => true),
    );
    const raw: unknown = host.send.mock.calls[0]?.[0];
    if (typeof raw !== "string") throw new Error("Missing room summary");
    const { payload } = JSON.parse(raw) as { payload: unknown };
    const summary = playbackStatusSummarySchema.parse(payload);
    const first = summary.reports[0]!;
    expect(first.report).toEqual(report);
    expect(first.liveStats).toEqual(stats);
    expect(first.livePipeline).toEqual(livePipeline);
    expect(
      playbackStatusSummarySchema.safeParse({
        ...summary,
        reports: [
          {
            ...first,
            livePipeline: { ...first.livePipeline, extra: "invalid" },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("revalidates every send and excludes a revoked connection immediately", () => {
    const hub = createHub();
    const revoked = socket();
    const current = socket();
    let authorized = true;
    hub.add(
      "room",
      "old",
      revoked,
      access(() => authorized),
    );
    hub.add(
      "room",
      "current",
      current,
      access(() => true),
    );
    const payload = { type: "room.snapshot", revision: 4, transport: null };

    hub.broadcast("room", payload);
    expect(revoked.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(payload),
    );
    authorized = false;
    revoked.send.mockClear();
    current.send.mockClear();
    hub.broadcast("room", payload);

    expect(revoked.send).not.toHaveBeenCalled();
    expect(revoked.close).toHaveBeenCalledExactlyOnceWith(
      4001,
      "session invalid",
    );
    expect(current.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(payload),
    );
  });

  it("fails closed on authorization errors without blocking later peers", () => {
    const hub = createHub();
    const broken = socket();
    broken.close.mockImplementation(() => {
      throw new Error("close failure");
    });
    const current = socket();
    hub.add(
      "room",
      "broken",
      broken,
      access(() => {
        throw new Error("authorization failure");
      }),
    );
    hub.add(
      "room",
      "current",
      current,
      access(() => true),
    );

    expect(() => hub.broadcast("room", { revision: 1 })).not.toThrow();
    expect(broken.send).not.toHaveBeenCalled();
    expect(broken.close).toHaveBeenCalledWith(4001, "session invalid");
    expect(current.send).toHaveBeenCalledExactlyOnceWith('{"revision":1}');
  });

  it("isolates a send failure and retains optional-access compatibility", () => {
    const hub = createHub();
    const broken = socket();
    broken.send.mockImplementation(() => {
      throw new Error("send failure");
    });
    const legacy = socket();
    const closed = socket();
    closed.readyState = 3;
    const validateClosed = vi.fn(() => true);
    hub.add(
      "room",
      "broken",
      broken,
      access(() => true),
    );
    hub.add("room", "legacy", legacy);
    hub.add("room", "closed", closed, access(validateClosed));

    expect(() => hub.broadcast("room", { revision: 2 })).not.toThrow();
    expect(broken.close).toHaveBeenCalledWith(1011, "send failed");
    expect(legacy.send).toHaveBeenCalledExactlyOnceWith('{"revision":2}');
    expect(closed.send).not.toHaveBeenCalled();
    expect(validateClosed).not.toHaveBeenCalled();
  });
});
