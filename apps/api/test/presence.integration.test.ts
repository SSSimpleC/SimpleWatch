import { get, type IncomingMessage } from "node:http";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";

const password = "presence-test-password-24-characters";
const publicOrigin = "https://watch.example.test";
let now: number;
let built: BuiltApp;
let origin: string;

beforeEach(async () => {
  now = 1_750_000_000_000;
  built = await buildApp({
    databasePath: ":memory:",
    migrationsPath: resolve("migrations"),
    publicOrigin,
    now: () => now,
    authFailureDelay: () => Promise.resolve(),
  });
  await built.authService.provisionAccounts([
    { username: "Host", role: "host", password },
    { username: "Viewer", role: "viewer", password },
  ]);
  origin = await built.app.listen({ host: "127.0.0.1", port: 0 });
});

afterEach(async () => {
  await built.app.close();
});

function login(name: string) {
  return built.authService.login(name, password, "127.0.0.1");
}

function cookie(token: string) {
  return "__Host-sw_session=" + token;
}

async function page(token: string) {
  // Each tab owns a socket. A pooled fetch client may open a speculative
  // replacement socket after aborting a stream and delay server shutdown.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      origin + "/api/v1/presence/events",
      {
        headers: { cookie: cookie(token) },
        agent: false,
      },
      resolve,
    ).once("error", reject);
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("text/event-stream");
  expect(response.headers["cache-control"]).toContain("no-store");
  const reader = response.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "";
  return {
    close: () => response.destroy(),
    async next() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith(":")) continue;
          const [event, data] = frame.split("\n");
          return {
            event: event?.slice(7),
            data: JSON.parse(data!.slice(6)) as unknown,
          };
        }
        const chunk = await reader.next();
        if (chunk.done) return null;
        buffer += String(chunk.value);
      }
    },
  };
}

function online(...users: Array<Awaited<ReturnType<typeof login>>>) {
  return {
    event: "presence",
    data: {
      members: users.map(({ account }) => ({
        accountId: account.id,
        nickname: account.username,
      })),
    },
  };
}

const expired = { event: "session-expired", data: { state: "expired" } };

describe("authenticated page presence over localhost SSE", () => {
  it("includes six active accounts even with no screening or voice connection", async () => {
    const names = ["Host", "A", "B", "C", "D", "E"];
    await built.authService.provisionAccounts(
      names.map((username) => ({
        username,
        password,
        role: username === "Host" ? "host" : "viewer",
      })),
    );
    const users: Array<Awaited<ReturnType<typeof login>>> = [];
    for (const name of names) {
      const user = await login(name);
      users.push(user);
      const current = await page(user.sessionToken);
      expect(await current.next()).toEqual(online(...users));
    }
    expect(
      built.database.prepare("SELECT 1 FROM room_wait_queue").all(),
    ).toEqual([]);
  });

  it("counts pages, not cookies, voice participants or screening seats, until the last tab closes", async () => {
    const host = await login("Host");
    const viewer = await login("Viewer");
    const watch = await page(host.sessionToken);
    expect(await watch.next()).toEqual(online(host));
    const first = await page(viewer.sessionToken);
    expect(await first.next()).toEqual(online(host, viewer));
    expect(await watch.next()).toEqual(online(host, viewer));
    const second = await page(viewer.sessionToken);
    expect(await second.next()).toEqual(online(host, viewer));
    const session = built.authService.authenticate(viewer.sessionToken);
    const grant = await built.voice.join(session);
    built.voice.leave(session, grant.identity);
    first.close();
    const third = await page(host.sessionToken);
    expect(await third.next()).toEqual(online(host, viewer));
    second.close();
    expect(await watch.next()).toEqual(online(host));
    expect(built.authService.authenticate(viewer.sessionToken).account_id).toBe(
      viewer.account.id,
    );
    expect(
      built.database.prepare("SELECT 1 FROM room_wait_queue").all(),
    ).toEqual([]);
    expect(
      built.database.prepare("SELECT 1 FROM room_device_leases").all(),
    ).toEqual([]);
  });

  it("survives cookie rotation, rejects obsolete cookies, and expires only the logged-out device", async () => {
    const first = await login("Viewer");
    const second = await login("Viewer");
    const a = await page(first.sessionToken);
    expect(await a.next()).toEqual(online(first));
    now += 24 * 60 * 60 * 1000;
    const rotated = built.authService.resume(first.sessionToken);
    for (const token of ["", first.sessionToken]) {
      const denied = await fetch(origin + "/api/v1/presence/events", {
        headers: { cookie: cookie(token) },
      });
      expect(denied.status).toBe(401);
      expect(await denied.text()).not.toContain("Viewer");
    }
    const b = await page(second.sessionToken);
    expect(await b.next()).toEqual(online(second));
    const host = await login("Host");
    const watch = await page(host.sessionToken);
    expect(await watch.next()).toEqual(online(host, second));
    expect(await a.next()).toEqual(online(host, second));
    expect(await b.next()).toEqual(online(host, second));
    const logout = await fetch(origin + "/api/v1/auth/logout", {
      method: "POST",
      headers: {
        origin: publicOrigin,
        cookie: cookie(rotated.sessionToken!),
        "x-csrf-token": first.csrfToken,
      },
    });
    expect(logout.status).toBe(204);
    expect(await a.next()).toEqual(expired);
    expect(await a.next()).toBeNull();
    const probe = await page(host.sessionToken);
    expect(await probe.next()).toEqual(online(host, second));
    built.authService.logout(second.sessionToken);
    expect(await b.next()).toEqual(expired);
    expect(await watch.next()).toEqual(online(host));
  });

  it("rechecks all page subscriptions in a single poll and stops polling when no streams remain", async () => {
    const viewer = await login("Viewer");
    const pages = await Promise.all([
      page(viewer.sessionToken),
      page(viewer.sessionToken),
    ]);
    for (const current of pages)
      expect(await current.next()).toEqual(online(viewer));
    const checks = vi.spyOn(built.authService, "refreshPresence");
    now += 7 * 24 * 60 * 60 * 1000;
    for (const current of pages) expect(await current.next()).toEqual(expired);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks.mock.calls[0]?.[0]).toHaveLength(1);
    built.authService.logout(viewer.sessionToken);
    await Promise.resolve();
    expect(checks).toHaveBeenCalledTimes(1);
  });
});
