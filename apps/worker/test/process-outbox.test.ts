import { describe, expect, it, vi } from "vitest";

import {
  processOutboxItem,
  reconcileRtcParticipants,
  type LiveKitRoomAdmin,
} from "../src/process-outbox.js";

const roomId = "0198a1c2-4b20-7a11-8000-000000000001";
const memberId = "0198a1c2-4b20-7a11-8000-000000000002";

describe("processOutboxItem", () => {
  it("removes and revokes a kicked LiveKit participant", async () => {
    // Arrange
    const removeParticipant = vi.fn(() => Promise.resolve());
    const livekit: LiveKitRoomAdmin = { removeParticipant };

    // Act
    await processOutboxItem(
      {
        id: "outbox-1",
        kind: "rtc.remove-participant",
        payload: { roomId, memberId },
        leaseToken: "lease",
      },
      {
        livekit,
        mediamtxControlUrl: "http://127.0.0.1:9997",
      },
    );

    // Assert
    expect(removeParticipant).toHaveBeenCalledOnce();
    expect(removeParticipant).toHaveBeenCalledWith(`voice:${roomId}`, memberId);
  });

  it("validates participants after listing them and also cleans closed voice rooms", async () => {
    // Arrange
    const removeParticipant = vi.fn(() => Promise.resolve());
    const listParticipants = vi.fn(() =>
      Promise.resolve([
        { identity: memberId },
        { identity: "0198a1c2-4b20-7a11-8000-000000000003" },
      ]),
    );

    // Act
    const removed = await reconcileRtcParticipants(
      {
        listParticipants,
        removeParticipant,
        listRooms: () => Promise.resolve([{ name: `voice:${roomId}` }]),
      },
      (_roomId, identities) =>
        Promise.resolve(identities.filter((identity) => identity !== memberId)),
    );

    // Assert
    expect(removed).toBe(1);
    expect(removeParticipant).toHaveBeenCalledWith(
      `voice:${roomId}`,
      "0198a1c2-4b20-7a11-8000-000000000003",
    );
  });

  it("uses the captured v2 identity and never resolves an old removal to the current device", async () => {
    const identity = `v2:${memberId}:0198a1c2-4b20-7a11-8000-000000000004:1750000000000`;
    const removeParticipant = vi.fn(() => Promise.resolve());
    await processOutboxItem(
      {
        id: "old-owner",
        kind: "rtc.remove-participant",
        leaseToken: "lease",
        payload: { roomId, memberId, rtcIdentity: identity },
      },
      {
        livekit: { removeParticipant },
        mediamtxControlUrl: "http://127.0.0.1:9997",
      },
    );
    expect(removeParticipant).toHaveBeenCalledWith(`voice:${roomId}`, identity);
  });

  it("does not kick a newly acquired lease when enumeration races with takeover", async () => {
    let owner = "old";
    const removeParticipant = vi.fn(() => Promise.resolve());
    const validate = vi.fn((_roomId: string, identities: string[]) =>
      Promise.resolve(identities.filter((identity) => identity !== owner)),
    );
    const removed = await reconcileRtcParticipants(
      {
        listRooms: () =>
          Promise.resolve([{ name: `voice:${roomId}` }, { name: "unrelated" }]),
        listParticipants: () => {
          owner = "new";
          return Promise.resolve([{ identity: "old" }, { identity: "new" }]);
        },
        removeParticipant,
      },
      validate,
    );
    expect(validate).toHaveBeenCalledWith(roomId, ["old", "new"]);
    expect(removed).toBe(1);
    expect(removeParticipant).toHaveBeenCalledWith(`voice:${roomId}`, "old");
  });

  it("does not remove any participant when authoritative validation is unavailable", async () => {
    const removeParticipant = vi.fn(() => Promise.resolve());
    await expect(
      reconcileRtcParticipants(
        {
          listRooms: () => Promise.resolve([{ name: `voice:${roomId}` }]),
          listParticipants: () => Promise.resolve([{ identity: memberId }]),
          removeParticipant,
        },
        () => Promise.reject(new Error("API unavailable")),
      ),
    ).rejects.toThrow("API unavailable");
    expect(removeParticipant).not.toHaveBeenCalled();
  });

  it("sweeps unrecorded OBS publishers across pages without kicking the next broadcast", async () => {
    const cutoff = "2026-12-27T11:00:00.001Z";
    const old = {
      state: "publish",
      path: "obs",
      created: "2026-12-27T19:00:00.000999999+08:00",
    };
    const pages = [
      [
        { ...old, id: "reader", state: "read" },
        { ...old, id: "other", path: "other" },
      ],
      [
        { ...old, id: "equal", created: cutoff },
        { ...old, id: "new", path: "new" },
      ],
      [{ ...old, id: "missing" }],
    ];
    const kicked: string[] = [];
    const fetchImpl = vi.fn((url: URL) => {
      if (url.pathname.endsWith("/list")) {
        if (kicked.length)
          return Promise.resolve(
            Response.json({ itemCount: 0, pageCount: 0, items: [] }),
          );
        return Promise.resolve(
          Response.json({
            itemCount: 5,
            pageCount: pages.length,
            items: pages[Number(url.searchParams.get("page"))],
          }),
        );
      }
      kicked.push(url.pathname);
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as unknown as typeof fetch;
    await processOutboxItem(
      {
        id: "cut",
        kind: "mediamtx.drain-path",
        leaseToken: "lease",
        payload: {
          roomId,
          memberId,
          sessionIds: [],
          drainPath: "obs",
          claimedAtMs: Date.parse(cutoff),
        },
      },
      {
        livekit: { removeParticipant: vi.fn() },
        mediamtxControlUrl: "http://localhost:9997",
        fetchImpl,
      },
    );
    expect(kicked).toEqual(
      ["reader", "equal", "missing"].map(
        (id) => "/v3/webrtcsessions/kick/" + id,
      ),
    );
  });

  it.each(["newer", "lingering"] as const)(
    "keeps the path fenced on a %s session",
    async (scenario) => {
      const created = "2026-12-27T11:00:00.001Z";
      const requests: string[] = [];
      const fetchImpl = vi.fn((url: URL) => {
        requests.push(url.pathname);
        return Promise.resolve(
          url.pathname.endsWith("/list")
            ? Response.json({
                itemCount: 1,
                pageCount: 1,
                items: [
                  { id: "publisher", state: "publish", path: "obs", created },
                ],
              })
            : new Response(null, { status: 204 }),
        );
      }) as unknown as typeof fetch;
      await expect(
        processOutboxItem(
          {
            kind: "mediamtx.drain-path",
            id: "cut",
            leaseToken: "lease",
            payload: {
              roomId,
              memberId,
              sessionIds: [],
              drainPath: "obs",
              claimedAtMs: Date.parse(created) - (scenario === "newer" ? 1 : 0),
            },
          },
          {
            livekit: { removeParticipant: vi.fn() },
            mediamtxControlUrl: "http://localhost:9997",
            fetchImpl,
          },
        ),
      ).rejects.toThrow();
      expect(requests.filter((path) => path.includes("kick"))).toHaveLength(
        scenario === "newer" ? 0 : 1,
      );
    },
  );

  it("revokes known IDs even when discovery fails and keeps the sweep retryable", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(
      processOutboxItem(
        {
          id: "cut",
          kind: "mediamtx.drain-path",
          leaseToken: "lease",
          payload: {
            roomId,
            memberId,
            sessionIds: ["known"],
            drainPath: "obs",
            claimedAtMs: Date.now(),
          },
        },
        {
          livekit: { removeParticipant: vi.fn() },
          mediamtxControlUrl: "http://localhost:9997",
          fetchImpl,
        },
      ),
    ).rejects.toThrow("HTTP 503");
    expect(fetchImpl.mock.calls[0]?.[0]).toHaveProperty(
      "pathname",
      "/v3/webrtcsessions/kick/known",
    );
  });

  it.each([204, 503])(
    "still sweeps the exact path after a recorded kick fails (sweep kick: %i)",
    async (sweepStatus) => {
      const created = "2026-12-27T11:00:00.001Z";
      const requests: string[] = [];
      const fetchImpl = vi.fn((url: URL) => {
        requests.push(url.pathname);
        if (url.pathname.endsWith("/list")) {
          return Promise.resolve(
            Response.json({
              itemCount: 2,
              pageCount: 1,
              items: [
                { id: "unrecorded", path: "obs", state: "publish", created },
                { id: "unrelated", path: "other", state: "publish", created },
              ],
            }),
          );
        }
        const status = url.pathname.endsWith("/known") ? 500 : sweepStatus;
        return Promise.resolve(new Response(null, { status }));
      }) as unknown as typeof fetch;
      const result = processOutboxItem(
        {
          id: "cut",
          kind: "mediamtx.drain-path",
          leaseToken: "lease",
          payload: {
            roomId,
            memberId,
            sessionIds: ["known"],
            drainPath: "obs",
            claimedAtMs: Date.parse(created),
          },
        },
        {
          livekit: { removeParticipant: vi.fn() },
          mediamtxControlUrl: "http://localhost:9997",
          fetchImpl,
        },
      );
      await expect(result).rejects.toThrow("HTTP 500");
      if (sweepStatus === 503) await expect(result).rejects.toThrow("HTTP 503");
      expect(requests).toEqual([
        "/v3/webrtcsessions/kick/known",
        "/v3/webrtcsessions/list",
        "/v3/webrtcsessions/kick/unrecorded",
      ]);
    },
  );

  it("kicks every recorded MediaMTX session and accepts an already-gone session", async () => {
    // Arrange
    const requests: string[] = [];
    const fetchImpl = vi.fn((input: URL | RequestInfo) => {
      requests.push(
        input instanceof URL
          ? input.toString()
          : typeof input === "string"
            ? input
            : input.url,
      );
      return Promise.resolve(
        new Response(null, {
          status: requests.length === 1 ? 204 : 404,
        }),
      );
    }) as unknown as typeof fetch;

    // Act
    await processOutboxItem(
      {
        id: "outbox-2",
        kind: "mediamtx.kick-sessions",
        payload: {
          roomId,
          memberId,
          sessionIds: ["session/a", "gone", "session/a"],
        },
        leaseToken: "lease",
      },
      {
        livekit: { removeParticipant: vi.fn(() => Promise.resolve()) },
        mediamtxControlUrl: "http://127.0.0.1:9997",
        fetchImpl,
      },
    );

    // Assert
    expect(requests).toEqual([
      "http://127.0.0.1:9997/v3/webrtcsessions/kick/session%2Fa",
      "http://127.0.0.1:9997/v3/webrtcsessions/kick/gone",
    ]);
  });

  it("accepts a legacy 512-session payload while limiting each concurrent batch to 32", async () => {
    // Arrange
    const sessionIds = Array.from(
      { length: 512 },
      (_, index) => `legacy-session-${index}`,
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const requests: string[] = [];
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      requests.push(
        input instanceof URL
          ? input.toString()
          : typeof input === "string"
            ? input
            : input.url,
      );
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    // Act
    await processOutboxItem(
      {
        id: "legacy-outbox",
        kind: "mediamtx.kick-sessions",
        payload: { roomId, memberId, sessionIds },
        leaseToken: "lease",
      },
      {
        livekit: { removeParticipant: vi.fn(() => Promise.resolve()) },
        mediamtxControlUrl: "http://127.0.0.1:9997",
        fetchImpl,
      },
    );

    // Assert
    expect(requests).toHaveLength(512);
    expect(new Set(requests).size).toBe(512);
    expect(maxInFlight).toBe(32);
  });

  it("fails the lease attempt when MediaMTX rejects a kick", async () => {
    // Arrange
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 503 })),
    );

    // Act
    const operation = processOutboxItem(
      {
        id: "outbox-3",
        kind: "mediamtx.kick-sessions",
        payload: { roomId, memberId, sessionIds: ["session-1"] },
        leaseToken: "lease",
      },
      {
        livekit: { removeParticipant: vi.fn(() => Promise.resolve()) },
        mediamtxControlUrl: "http://127.0.0.1:9997",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    // Assert
    await expect(operation).rejects.toThrow("HTTP 503");
  });
});
