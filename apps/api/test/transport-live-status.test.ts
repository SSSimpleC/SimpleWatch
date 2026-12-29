import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppDatabase } from "../src/database.js";
import { TransportService } from "../src/services/transport-service.js";

afterEach(() => vi.unstubAllGlobals());

function harness(mediamtxControlUrl = "http://mediamtx:9997") {
  let now = 0;
  let source: unknown = { type: "webRTCSession", id: "publisher" };
  let ready = true;
  let extra: Record<string, unknown> = {};
  let body = metrics("publisher", 0, 0, 0);
  const metricsFetch = vi.fn(() => Promise.resolve(new Response(body)));
  const fetchMock = vi.fn((url: string | URL | Request) => {
    const address =
      typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (new URL(address).pathname === "/metrics") return metricsFetch();
    return Promise.resolve(
      new Response(
        JSON.stringify({
          items: [
            {
              name: "program",
              ready,
              source,
              tracks: ["H264", "Opus"],
              ...extra,
            },
          ],
        }),
      ),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const database = {
    prepare: () => ({
      get: () => ({
        live_path: "program",
        host_member_id: "0198a1c2-4b20-7a11-8000-000000000001",
        member_id: "0198a1c2-4b20-7a11-8000-000000000001",
        device_id: "0198a1c2-4b20-7a11-8000-000000000002",
        acquired_at: 1,
        revision: 1,
      }),
    }),
  } as unknown as AppDatabase;
  const service = new TransportService(database, {
    mediaJwtSecret: "test-live-media-secret-at-least-32-bytes",
    obsCredentialEncryptionKey: "test-live-obs-secret-at-least-32-bytes",
    mediaOrigin: "https://watch.example.test",
    livekitApiKey: "test-key",
    livekitApiSecret: "test-livekit-secret-at-least-32-bytes",
    livekitUrl: "wss://watch.example.test/voice",
    mediamtxControlUrl,
    now: () => now,
  });
  return {
    service,
    metricsFetch,
    fetchMock,
    set: (options: {
      now?: number;
      source?: unknown;
      body?: string;
      ready?: boolean;
      extra?: Record<string, unknown>;
    }) => {
      if (options.now !== undefined) now = options.now;
      if (options.source !== undefined) source = options.source;
      if (options.body !== undefined) body = options.body;
      if (options.ready !== undefined) ready = options.ready;
      if (options.extra !== undefined) extra = options.extra;
    },
  };
}

// Label names and counter names match MediaMTX v1.18.2 internal/metrics/metrics.go.
function metrics(
  id: string,
  bytes: number,
  packets: number,
  lost: number,
  state = "publish",
  path = "program",
) {
  const labels = `id="${id}",path="${path}",remoteAddr="127.0.0.1:1000",state="${state}"`;
  return (
    `webrtc_sessions_inbound_bytes{${labels}} ${bytes}\n` +
    `webrtc_sessions_inbound_rtp_packets{${labels}} ${packets}\n` +
    `webrtc_sessions_inbound_rtp_packets_lost{${labels}} ${lost}\n`
  );
}

describe("live source session statistics", () => {
  it.each([1, 2, 6])(
    "reads the declared %i-channel layout from tracks2, not track count",
    async (channelCount) => {
      const test = harness();
      test.set({
        ready: false,
        extra: {
          online: true,
          available: true,
          tracks: [],
          tracks2: [
            { codec: "H264" },
            { codec: "Opus", codecProps: { channelCount } },
          ],
        },
      });
      expect(await test.service.getLiveStatus("room")).toMatchObject({
        state: channelCount === 2 ? "online" : "offline",
        audioTrackCount: 1,
        videoTrackCount: 1,
        audioCodec: "Opus",
        videoCodec: "H264",
        audioChannelCount: channelCount,
      });
    },
  );

  it("omits unknown or ambiguous channel counts", async () => {
    const test = harness();
    for (const tracks of [
      ["H264", "Opus"],
      ["H264", { codec: "Opus", codecProps: { channelCount: 0 } }],
      ["H264", { codec: "Opus", codecProps: { channelCount: 2 } }, "Opus"],
    ]) {
      test.set({ extra: { tracks } });
      const status = await test.service.getLiveStatus("room");
      expect(status).not.toHaveProperty("audioChannelCount");
      expect(status.state).toBe(tracks.length === 2 ? "online" : "offline");
    }
  });

  it("accepts OBS HEVC without mistaking profile text for the video codec", async () => {
    const test = harness();
    test.set({
      extra: {
        tracks2: [
          { codec: "H265", codecProps: { profile: "H264" } },
          { codec: "Opus" },
        ],
      },
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "online",
      videoCodec: "H265",
      audioCodec: "Opus",
      sourceHealth: "unknown",
    });
    test.metricsFetch.mockClear();
    test.set({ extra: { online: false, available: true } });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "offline",
    });
    expect(test.metricsFetch).not.toHaveBeenCalled();
  });

  it("uses the native metrics port without changing the control endpoint", async () => {
    const test = harness("http://127.0.0.1:19997");
    await test.service.getLiveStatus("room");
    expect(
      test.fetchMock.mock.calls.map(([url]) =>
        typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
      ),
    ).toEqual([
      "http://127.0.0.1:19997/v3/paths/list",
      "http://127.0.0.1:19998/metrics",
    ]);
  });

  it("selects only the current publisher, not readers or previous publishers on its path", async () => {
    const test = harness();
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    test.set({
      now: 2000,
      body:
        metrics("publisher", 1_000_000, 1000, 50) +
        metrics("old-publisher", 99_000_000, 1000, 0) +
        metrics("reader", 99_000_000, 1000, 0, "read") +
        metrics("publisher", 99_000_000, 1000, 0, "publish", "another-program"),
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceBitrateMbps: 4,
      sourcePacketLossPercent: 50 / 10.5,
      sourceHealth: "poor",
    });
  });

  it("does not carry a healthy baseline through missing tracks or an interrupted scrape", async () => {
    const test = harness();
    await test.service.getLiveStatus("room");
    test.set({ now: 2000, body: metrics("publisher", 1_000_000, 1000, 0) });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "good",
    });
    test.set({ now: 2300, extra: { tracks2: [{ codec: "H264" }] } });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "offline",
      sourceHealth: "unknown",
      sourceBitrateMbps: null,
    });
    test.set({ now: 2400, extra: {} });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    expect(test.metricsFetch).toHaveBeenCalledTimes(3);
    test.metricsFetch.mockRejectedValueOnce(new Error("metrics timeout"));
    test.set({ now: 4400 });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "online",
      sourceHealth: "unknown",
    });
    test.set({ now: 6400, body: metrics("publisher", 2_000_000, 2000, 0) });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
  });

  it("re-samples a replacement publisher even within the cache window", async () => {
    const test = harness();
    await test.service.getLiveStatus("room");
    test.set({
      now: 1000,
      source: { type: "webRTCSession", id: "replacement" },
      body: metrics("replacement", 0, 0, 0),
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    test.set({ now: 3000, body: metrics("replacement", 1_000_000, 1000, 0) });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "good",
      sourceBitrateMbps: 4,
    });
  });

  it("shares metrics results for two seconds and concurrent path requests", async () => {
    const test = harness();
    const first = await Promise.all(
      Array.from({ length: 5 }, () => test.service.getLiveStatus("room")),
    );
    expect(first.every((status) => status.sourceHealth === "unknown")).toBe(
      true,
    );
    expect(test.metricsFetch).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).toHaveBeenCalledTimes(2);
    test.set({ now: 1000 });
    await test.service.getLiveStatus("room");
    expect(test.metricsFetch).toHaveBeenCalledTimes(1);
    test.set({ now: 2000, body: metrics("publisher", 1_000_000, 1000, 0) });
    const second = await Promise.all(
      Array.from({ length: 5 }, () => test.service.getLiveStatus("room")),
    );
    expect(second.every((status) => status.sourceBitrateMbps === 4)).toBe(true);
    expect(test.metricsFetch).toHaveBeenCalledTimes(2);
  });

  it("does not overlap a slow metrics request or let concurrent observers reset its baseline", async () => {
    const test = harness();
    let resolve!: (response: Response) => void;
    test.metricsFetch.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const first = test.service.getLiveStatus("room");
    await vi.waitFor(() => expect(test.metricsFetch).toHaveBeenCalledTimes(1));
    test.set({ now: 2500 });
    const second = test.service.getLiveStatus("room");
    resolve(new Response(metrics("publisher", 1000, 10, 0)));
    expect(await first).toMatchObject({ sourceHealth: "unknown" });
    expect(await second).toMatchObject({ sourceHealth: "unknown" });
    expect(test.metricsFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["absent", "# missing metrics"],
    [
      "empty loss counter",
      metrics("publisher", 1000, 100, 0).trimEnd().slice(0, -1),
    ],
    ["zero traffic", metrics("publisher", 0, 0, 0)],
    ["only reader", metrics("reader", 1000, 100, 0, "read")],
    ["other source", metrics("other", 1000, 100, 0)],
  ])("never reports healthy with %s metrics", async (_label, body) => {
    const test = harness();
    await test.service.getLiveStatus("room");
    test.set({ now: 2000, body });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
      sourcePacketLossPercent: null,
    });
  });

  it("treats malformed control data as unknown, not an instruction to tear down WHEP", async () => {
    const test = harness();
    test.fetchMock.mockResolvedValueOnce(new Response("{}"));
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "unknown",
      sourceHealth: "unknown",
    });
    expect(test.metricsFetch).not.toHaveBeenCalled();
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "online",
      sourceHealth: "unknown",
    });
  });

  it("requires all counters and an authoritative source identity", async () => {
    const test = harness();
    await test.service.getLiveStatus("room");
    test.set({
      now: 2000,
      body: metrics("publisher", 1000, 100, 0)
        .split("\n")
        .slice(0, 2)
        .join("\n"),
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
      sourcePacketLossPercent: null,
    });
    test.set({ now: 4000, source: { type: "webRTCSession" } });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "online",
      sourceHealth: "unknown",
    });
    test.set({ now: 6000, source: { type: "rtmpConn", id: "publisher" } });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
  });

  it("resets after publisher replacement, rollback, long sample gaps and offline transitions", async () => {
    const test = harness();
    await test.service.getLiveStatus("room");
    test.set({ now: 2000, body: metrics("publisher", 1_000_000, 1000, 0) });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "good",
    });
    test.set({
      now: 4000,
      source: { type: "webRTCSession", id: "new-publisher" },
      body: metrics("new-publisher", 2_000_000, 2000, 0),
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    test.set({ now: 6000, body: metrics("new-publisher", 1000, 1, 0) });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    test.set({
      now: 22_000,
      body: metrics("new-publisher", 3_000_000, 3000, 0),
    });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
    test.set({ now: 24_000, ready: false });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      state: "offline",
    });
    test.set({ now: 26_000, ready: true });
    expect(await test.service.getLiveStatus("room")).toMatchObject({
      sourceHealth: "unknown",
    });
  });
});
