import { once } from "node:events";
import { setImmediate } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v7 as uuidv7 } from "uuid";
import type { WebSocket } from "ws";

import { buildApp, type BuiltApp } from "../src/app.js";

const origin = "https://signals.example.test";
const password = "seat-signal-test-only-password";
const sockets: WebSocket[] = [];
let built: BuiltApp;
let now: number;
let roomId: string;
let hostToken: string;
let hostCsrf: string;
let hostId: string;
let viewerToken: string;
let memberId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  now = 1_780_000_000_000;
  built = await buildApp({
    databasePath: ":memory:",
    publicOrigin: origin,
    now: () => now,
  });
  const { authService, roomService } = built;
  await authService.provisionAccounts([
    { username: "Host", role: "host", password },
    { username: "Viewer", role: "viewer", password },
  ]);
  const login = await authService.login("Host", password, "127.0.0.1");
  hostToken = login.sessionToken;
  hostCsrf = login.csrfToken;
  const room = roomService.createAccountRoom(
    authService.authenticate(hostToken),
  );
  roomId = room.roomId;
  hostId = room.memberId;
  viewerToken = (await authService.login("Viewer", password, "127.0.0.2"))
    .sessionToken;
  const entry = roomService.enterAccountRoom(
    authService.authenticate(viewerToken),
  );
  if (entry.state !== "room") throw new Error("Viewer failed to join");
  memberId = entry.memberId;
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await built.app.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(token: string) {
  const messages: { type: string; payload: unknown }[] = [];
  const pings: Buffer[] = [];
  let pong: WebSocket["pong"];
  const socket = await built.app.injectWS(
    `/api/v1/rooms/${roomId}/ws`,
    {
      headers: {
        origin,
        cookie: `__Host-sw_session=${token}`,
        "sec-websocket-protocol": "simplewatch.v1",
      },
    },
    {
      onInit(client) {
        // Reply manually to control RTT and deliberately replay stale nonces.
        pong = client.pong.bind(client);
        vi.spyOn(client, "pong").mockImplementation(() => {});
        client.on("ping", (data: Buffer) => pings.push(data));
        client.on("message", (data: Buffer) => {
          messages.push(
            JSON.parse(data.toString()) as (typeof messages)[number],
          );
        });
      },
    },
  );
  sockets.push(socket);
  await setImmediate();
  return {
    server: [...built.app.websocketServer.clients].at(-1)!,
    socket,
    pings,
    messages,
    signals: () =>
      messages
        .filter(({ type }) => type === "room.signal")
        .map(({ payload }) => payload),
    async reply(delay: number, nonce = pings.at(-1)) {
      now += delay;
      pong(nonce);
      await setImmediate();
    },
    async hello(payload: unknown = { roomSignals: true }) {
      socket.send(
        JSON.stringify({
          v: 1,
          type: "room.hello",
          roomId,
          id: uuidv7(),
          sentAtMs: now,
          payload,
        }),
      );
      await setImmediate();
    },
  };
}

async function heartbeat() {
  now += 20_000;
  vi.advanceTimersByTime(20_000);
  await setImmediate();
}

describe("room signalling quality", () => {
  it("preserves legacy ordering, replays only coarse grades and never changes playback", async () => {
    const host = await connect(hostToken);
    const viewer = await connect(viewerToken);
    expect(host.pings).toHaveLength(1);
    expect(viewer.pings[0]).not.toEqual(host.pings[0]);
    await viewer.hello({});
    await viewer.reply(250);
    await host.reply(150);
    expect(viewer.messages.map(({ type }) => type)).toEqual(["room.snapshot"]);
    expect(host.signals()).toEqual([]);
    host.messages.length = 0;
    await host.hello({ playbackStatus: true, roomSignals: true });
    expect(host.messages.map(({ type }) => type)).toEqual([
      "room.snapshot",
      "playback.status.summary",
      "room.signal",
      "room.signal",
    ]);
    expect(host.signals()).toEqual([
      { memberId: hostId, quality: "poor" },
      { memberId, quality: "fair" },
    ]);
    await viewer.hello();
    expect(viewer.signals()).toEqual(host.signals());
    await viewer.hello();
    expect(viewer.signals()).toEqual([...host.signals(), ...host.signals()]);
    expect(built.roomService.getSnapshot(roomId).revision).toBe(0);
  });

  it("rejects mismatched and stale pongs, suppresses spikes and expires a missed sample", async () => {
    const host = await connect(hostToken);
    const viewer = await connect(viewerToken);
    await host.hello();
    const grades = () =>
      host
        .signals()
        .filter(
          (signal) => (signal as { memberId: string }).memberId === memberId,
        );
    await viewer.reply(0, host.pings[0]);
    expect(grades()).toEqual([]);
    await viewer.reply(249);
    const good = { memberId, quality: "good" };
    expect(grades()).toEqual([good]);
    const authenticate = vi.spyOn(built.roomService, "authenticate");
    await viewer.reply(500);
    expect(authenticate).not.toHaveBeenCalled();
    for (const delay of [401, 180, 450, 400]) {
      await heartbeat();
      await host.reply(0);
      authenticate.mockClear();
      await viewer.reply(delay);
      if (delay !== 400) {
        expect(grades()).toEqual([good]);
        expect(authenticate).toHaveBeenCalledTimes(1);
      }
    }
    expect(grades()).toEqual([good, { memberId, quality: "poor" }]);
    await heartbeat();
    await host.reply(0);
    const expired = viewer.pings.at(-1);
    await heartbeat();
    await viewer.reply(0, expired);
    expect(grades().at(-1)).toEqual({ memberId, quality: "unknown" });
    await viewer.reply(5);
    expect(grades().at(-1)).toEqual(good);
  });

  it("keeps one signal per seat across tabs, last disconnect and reconnect", async () => {
    const host = await connect(hostToken);
    await host.hello();
    const first = await connect(viewerToken);
    await first.reply(50);
    const second = await connect(viewerToken);
    await second.reply(400);
    for (const { server } of [second, first]) {
      const closed = once(server, "close");
      server.terminate();
      await closed;
      await setImmediate();
    }
    const fresh = await connect(viewerToken);
    expect(host.signals()).toEqual(
      ["good", "poor", "good", "unknown"].map((quality) => ({
        memberId,
        quality,
      })),
    );
    await fresh.reply(300);
    expect(host.signals().at(-1)).toEqual({ memberId, quality: "fair" });
  });

  it("never replays a displaced lease or delivers updates to a revoked listener", async () => {
    const host = await connect(hostToken);
    const old = await connect(viewerToken);
    await old.hello();
    await old.reply(100);
    const { authService, roomService } = built;
    const login = await authService.login("Viewer", password, "127.0.0.3");
    roomService.takeoverAccountRoom(
      authService.authenticate(login.sessionToken),
    );
    await host.hello();
    expect(host.signals()).toEqual([]);
    expect(old.socket.readyState).not.toBe(old.socket.OPEN);
    const active = await connect(login.sessionToken);
    await active.hello();
    built.database
      .prepare("UPDATE accounts SET enabled = 0 WHERE username = 'Host'")
      .run();
    await active.reply(250);
    expect(host.signals()).toEqual([]);
    expect(host.socket.readyState).not.toBe(host.socket.OPEN);
    expect(active.signals()).toEqual([{ memberId, quality: "fair" }]);
  });

  it("clears a kicked seat and refuses unauthenticated probes", async () => {
    const host = await connect(hostToken);
    const viewer = await connect(viewerToken);
    await host.hello();
    await viewer.reply(50);
    const kick = await built.app.inject({
      method: "POST",
      url: `/api/v1/rooms/${roomId}/members/${memberId}/kick`,
      headers: {
        origin,
        cookie: `__Host-sw_session=${hostToken}`,
        "x-csrf-token": hostCsrf,
      },
      payload: {},
    });
    expect(kick.statusCode).toBe(200);
    await setImmediate();
    expect(viewer.socket.readyState).not.toBe(viewer.socket.OPEN);
    expect(host.signals()).toEqual([
      { memberId, quality: "good" },
      { memberId, quality: "unknown" },
    ]);
    const invalid = await connect(viewerToken);
    expect(invalid.pings).toEqual([]);
    expect(invalid.messages).toEqual([]);
  });
});
