import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildApp, type BuiltApp } from "../../apps/api/src/app.js";
import * as security from "../../apps/api/src/security.js";
import {
  LoginAdmission,
  clientAddress,
} from "../../apps/api/src/login-admission.js";

const origin = "https://watch.example.test";
const internalToken = "security-internal-token-at-least-32-bytes";
const hostPassword = "host-security-password-24-chars";
const viewerPassword = "viewer-security-password-24";
let built: BuiltApp;
let root: string;
let currentNow: number;

beforeEach(async () => {
  currentNow = 1_750_000_000_000;
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/security-test-"));
  built = await buildApp({
    databasePath: join(root, "security.sqlite3"),
    migrationsPath: resolve("migrations"),
    publicOrigin: origin,
    mediaRoot: join(root, "media"),
    uploadRoot: join(root, "uploads"),
    inboxRoot: join(root, "inbox"),
    subtitleRoot: join(root, "subtitles"),
    internalHookToken: internalToken,
    now: () => currentNow,
    authFailureDelay: () => Promise.resolve(),
    trustedProxy: () => "192.0.2.9",
  });
  await built.authService.provisionAccounts([
    { username: "Host", role: "host", password: hostPassword },
    { username: "Simple", role: "viewer", password: viewerPassword },
  ]);
});

afterEach(async () => {
  await built.app.close();
  rmSync(root, { recursive: true, force: true });
});

describe("OWASP security regression", () => {
  it("separates real verification starts without delaying the first by a full window", async () => {
    const gate = new LoginAdmission((ms) => delay(ms));
    const begin = performance.now();
    const starts = await Promise.all(
      ["a", "b"].map((pair) =>
        gate.run(
          pair,
          () => undefined,
          () => Promise.resolve(performance.now()),
        ),
      ),
    );
    expect(starts[0]! - begin).toBeLessThan(900);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(995);
  });
  it("admits a bounded FIFO one check per second, releases errors and rechecks spent budgets", async () => {
    let clock = 0;
    let spent = false;
    const starts: number[] = [];
    const gate = new LoginAdmission(
      (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      () => clock,
    );
    const run = (i: number) =>
      gate.run(
        String(i),
        () => {
          if (i === 2 && spent) throw new Error("spent");
        },
        () => {
          starts.push(clock);
          spent = true;
          return i === 0
            ? Promise.reject(new Error("failed"))
            : Promise.resolve(i);
        },
      );
    const pending = [0, 1, 2, 3, 4, 5].map(run);
    const results = await Promise.allSettled([...pending, run(6), run(0)]);
    expect(results.map((r) => r.status)).toEqual([
      "rejected",
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    expect(starts).toEqual([0, 1000, 2000, 3000, 4000]);
    await expect(run(0)).rejects.toThrow("failed");
    const duplicate = run(3);
    await expect(run(3)).rejects.toMatchObject({ statusCode: 429 });
    await duplicate;
  });
  it("A07 uses strong fixed accounts, generic failures and revocable sessions", async () => {
    await expect(
      built.authService.provisionAccounts([
        { username: "Weak", role: "viewer", password: "short" },
      ]),
    ).rejects.toThrow("20–128");
    await expect(
      built.authService.login("missing", "wrong", "127.0.0.1"),
    ).rejects.toThrow("用户名或密码错误");
    await expect(
      built.authService.login("Host", "wrong", "127.0.0.2"),
    ).rejects.toThrow("用户名或密码错误");

    const login = await built.authService.login(
      "host",
      hostPassword,
      "127.0.0.3",
    );
    const session = built.authService.authenticate(login.sessionToken);
    expect(session.role).toBe("host");
    expect(() => built.authService.requireCsrf(session, "forged")).toThrow(
      "CSRF Token 无效",
    );
    built.authService.requireCsrf(session, login.csrfToken);
    built.authService.logout(login.sessionToken);
    expect(() => built.authService.authenticate(login.sessionToken)).toThrow();
  });

  it("closes every legacy active room during fixed-account replacement", async () => {
    const login = await built.authService.login(
      "Host",
      hostPassword,
      "127.0.0.20",
    );
    const session = built.authService.authenticate(login.sessionToken);
    const room = built.roomService.createAccountRoom(session);

    await built.authService.provisionAccounts([
      { username: "Host", role: "host", password: hostPassword },
      { username: "Simple", role: "viewer", password: viewerPassword },
    ]);

    expect(
      built.database
        .prepare("SELECT status FROM rooms WHERE id = ?")
        .get(room.roomId),
    ).toEqual({ status: "closed" });
    expect(
      built.database
        .prepare("SELECT left_at FROM room_members WHERE member_id = ?")
        .get(room.memberId),
    ).toEqual({ left_at: currentNow });
    expect(
      built.database
        .prepare("SELECT COUNT(*) AS count FROM room_device_leases")
        .get(),
    ).toEqual({ count: 0 });
  });

  it("expires after seven idle days and after thirty absolute days", async () => {
    const idle = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.4",
    );
    currentNow += 7 * 24 * 60 * 60 * 1000 + 1;
    expect(() => built.authService.authenticate(idle.sessionToken)).toThrow();

    currentNow = 1_750_000_000_000;
    const active = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.5",
    );
    for (let day = 6; day <= 24; day += 6) {
      currentNow = 1_750_000_000_000 + day * 24 * 60 * 60 * 1000;
      built.authService.authenticate(active.sessionToken);
    }
    currentNow = 1_750_000_000_000 + 30 * 24 * 60 * 60 * 1000 + 1;
    expect(() => built.authService.authenticate(active.sessionToken)).toThrow();
  });

  it("rotates the opaque session after twenty-four hours", async () => {
    const login = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.6",
    );
    currentNow += 24 * 60 * 60 * 1000 + 1;
    const resumed = built.authService.resume(login.sessionToken);
    expect(resumed.sessionToken).toBeTruthy();
    expect(() => built.authService.authenticate(login.sessionToken)).toThrow();
    expect(
      built.authService.authenticate(resumed.sessionToken).account_id,
    ).toBe(login.account.id);
  });

  it.each(["login", "resume", "bootstrap"] as const)(
    "accepts a rotated %s CSRF only for logout within the original login",
    async (stage) => {
      const first = await login("Host", hostPassword);
      const resume = () =>
        built.app.inject({
          method: "GET",
          url: "/api/v1/auth/session",
          headers: { cookie: first.cookie },
        });
      const resumed = await resume();
      expect(resumed.statusCode).toBe(200);
      const resumedCsrf = resumed.json<{ csrfToken: string }>().csrfToken;
      const room = await built.app.inject({
        method: "POST",
        url: "/api/v1/rooms",
        headers: { origin, cookie: first.cookie, "x-csrf-token": resumedCsrf },
        payload: {},
      });
      expect(room.statusCode).toBe(201);
      const roomId = room.json<{ room: { id: string } }>().room.id;
      const bootstrap = await built.app.inject({
        method: "GET",
        url: `/api/v1/rooms/${roomId}/bootstrap`,
        headers: { cookie: first.cookie },
      });
      expect(bootstrap.statusCode).toBe(200);
      const csrf = {
        login: first.csrfToken,
        resume: resumedCsrf,
        bootstrap: bootstrap.json<{ csrfToken: string }>().csrfToken,
      }[stage];
      currentNow += 24 * 60 * 60 * 1000 + 1;
      const rotated = await resume();
      expect(rotated.statusCode).toBe(200);
      const cookie = readCookie(rotated, "__Host-sw_session");
      const session = built.authService.authenticate(cookie.split("=")[1]);
      expect(() => built.authService.requireCsrf(session, csrf)).toThrow();
      const logout = (cookie: string, token = csrf, source = origin) =>
        built.app.inject({
          method: "POST",
          url: "/api/v1/auth/logout",
          headers: { origin: source, cookie, "x-csrf-token": token },
          payload: {},
        });
      const second = await login("Host", hostPassword);
      expect((await logout(second.cookie)).statusCode).toBe(401);
      expect(
        (await logout(cookie, csrf, "https://other.example.test")).statusCode,
      ).toBe(403);
      const changed = csrf.slice(0, -1) + (csrf.endsWith("x") ? "y" : "x");
      expect((await logout(cookie, changed)).statusCode).toBe(401);
      expect(
        (await logout(cookie, built.authService.voiceCsrf(session))).statusCode,
      ).toBe(401);
      expect((await logout(cookie)).statusCode).toBe(204);
      expect(() =>
        built.authService.authenticate(cookie.split("=")[1]),
      ).toThrow();
      expect((await logout(second.cookie, second.csrfToken)).statusCode).toBe(
        204,
      );
    },
  );

  it("expires the logout-only cookie alias after one minute", async () => {
    const first = await login("Simple", viewerPassword);
    currentNow += 24 * 60 * 60 * 1000;
    const rotated = built.authService.resume(first.cookie.split("=")[1]);
    currentNow += 60_000;
    const response = await built.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        origin,
        cookie: first.cookie,
        "x-csrf-token": first.csrfToken,
      },
      payload: {},
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(built.authService.authenticate(rotated.sessionToken).username).toBe(
      "Simple",
    );
  });

  it("rejects a verified password replaced before the login transaction", async () => {
    const nextPassword = "replacement-security-password-24-chars";
    const verify = security.verifyPassword;
    const pending = vi
      .spyOn(security, "verifyPassword")
      .mockImplementationOnce(async (hash, password) => {
        const valid = await verify(hash, password);
        expect(valid).toBe(true);
        await built.authService.manageAccount({
          username: "Simple",
          password: nextPassword,
        });
        return valid;
      });
    try {
      await expect(
        built.authService.login("Simple", viewerPassword, "127.0.0.8"),
      ).rejects.toMatchObject({ statusCode: 401, message: "用户名或密码错误" });
      expect(pending).toHaveBeenCalledOnce();
    } finally {
      pending.mockRestore();
    }
    expect(
      built.database.prepare("SELECT 1 FROM account_sessions").get(),
    ).toBeUndefined();
    await expect(login("Simple", nextPassword)).resolves.toBeDefined();
  });

  it("rotates one account password and revokes every existing device", async () => {
    const login = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.7",
    );
    const nextPassword = "viewer-next-password-24-chars";
    await built.authService.manageAccount({
      username: "Simple",
      password: nextPassword,
    });
    expect(() => built.authService.authenticate(login.sessionToken)).toThrow();
    await expect(
      built.authService.login("Simple", viewerPassword, "127.0.0.8"),
    ).rejects.toThrow("用户名或密码错误");
    await expect(
      built.authService.login("Simple", nextPassword, "127.0.0.9"),
    ).resolves.toMatchObject({ account: { username: "Simple" } });
  });

  it("refreshes a young session without changing its opaque token", async () => {
    const login = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.10",
    );
    currentNow += 60 * 60 * 1000;
    const resumed = built.authService.resume(login.sessionToken);
    expect(resumed.sessionToken).toBeUndefined();
    expect(resumed.csrfToken).not.toBe(login.csrfToken);
    expect(
      built.authService.authenticate(login.sessionToken).last_seen_at,
    ).toBe(currentNow);
  });

  it("disables and re-enables a fixed account while revoking its devices", async () => {
    const login = await built.authService.login(
      "Simple",
      viewerPassword,
      "127.0.0.11",
    );
    await built.authService.manageAccount({
      username: "Simple",
      enabled: false,
    });
    expect(() => built.authService.authenticate(login.sessionToken)).toThrow();
    await expect(
      built.authService.login("Simple", viewerPassword, "127.0.0.12"),
    ).rejects.toThrow("用户名或密码错误");

    await built.authService.manageAccount({
      username: "Simple",
      enabled: true,
    });
    await expect(
      built.authService.login("Simple", viewerPassword, "127.0.0.13"),
    ).resolves.toMatchObject({ account: { username: "Simple" } });
  });

  it("A04 persists login throttling and ignores forged forwarded IPs", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await built.app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: { origin, "x-forwarded-for": `203.0.113.${attempt}` },
        payload: { username: "Host", password: "wrong" },
      });
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 5)).toEqual(Array(5).fill(401));
    expect(statuses[5]).toBe(429);
    expect(
      (
        built.database
          .prepare("SELECT SUM(attempts) AS attempts FROM auth_rate_limits")
          .get() as { attempts: number }
      ).attempts,
    ).toBeGreaterThanOrEqual(10);
  });

  it("separates real sources only behind the designated proxy and cools a targeted account", async () => {
    const proxy = "192.0.2.9";
    expect(clientAddress(proxy, "198.51.100.1, 198.51.100.2", proxy)).toBe(
      proxy,
    );
    expect(clientAddress(proxy, "2001:db8::1", proxy)).toBe("2001:db8::1");
    expect(clientAddress(proxy, "invalid", proxy)).toBe(proxy);
    const attempt = (i: number) =>
      built.app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        remoteAddress: proxy,
        headers: { origin, "x-forwarded-for": `198.51.100.${i}` },
        payload: { username: i % 2 ? "Host" : "HOST", password: "wrong" },
      });
    for (let i = 1; i <= 8; i++)
      expect((await attempt(i)).statusCode).toBe(401);
    currentNow += 29000;
    expect((await attempt(9)).statusCode).toBe(429);
    await built.authService.login("Simple", viewerPassword, "198.51.100.9");
    currentNow += 1000;
    await built.authService.login("Host", hostPassword, "198.51.100.9");
    expect((await attempt(10)).statusCode).toBe(401);
    expect((await attempt(11)).statusCode).toBe(401);
  });

  it("keeps IP history after success, expires spent windows and ignores cancelled logins", async () => {
    const service = built.authService;
    const ip = "192.0.2.100";
    await expect(
      service.login("Host", hostPassword, ip, () => true),
    ).rejects.toMatchObject({ statusCode: 429 });
    await expect(service.login("Host", "wrong", ip)).rejects.toMatchObject({
      statusCode: 401,
    });
    await service.login("Host", hostPassword, ip);
    const count = () =>
      built.database
        .prepare("SELECT COUNT(*) AS n FROM auth_rate_limits")
        .get();
    expect(count()).toEqual({ n: 1 });
    currentNow += 3600001;
    await expect(
      service.login("Simple", "wrong", "192.0.2.101"),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(count()).toEqual({ n: 3 });
  });

  it("caps oversized and malformed bodies before password verification, separately from session recovery", async () => {
    const submit = (payload: object) =>
      built.app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: { origin },
        payload,
      });
    expect((await submit({ padding: "x".repeat(4096) })).statusCode).toBe(413);
    for (let i = 1; i < 12; i++)
      expect((await submit({})).statusCode).toBe(400);
    const busy = await submit({});
    expect(busy.statusCode).toBe(429);
    expect(busy.headers["retry-after"]).toBe("10");
    expect(
      (await built.app.inject("/api/v1/auth/session")).statusCode,
    ).not.toBe(429);
    currentNow += 10000;
    expect(
      (await submit({ username: "Host", password: hostPassword })).statusCode,
    ).toBe(200);
  });

  it("A01/A03 enforces origin, CSRF and host role", async () => {
    const host = await login("Host", hostPassword);
    const crossOrigin = await built.app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: {
        cookie: host.cookie,
        origin: "https://evil.example",
        "x-csrf-token": host.csrfToken,
      },
      payload: {},
    });
    expect(crossOrigin.statusCode).toBe(403);
    const missingCsrf = await built.app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { cookie: host.cookie, origin },
      payload: {},
    });
    expect(missingCsrf.statusCode).toBe(401);

    const viewer = await login("Simple", viewerPassword);
    const viewerCreate = await built.app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: {
        cookie: viewer.cookie,
        origin,
        "x-csrf-token": viewer.csrfToken,
      },
      payload: {},
    });
    expect(viewerCreate.statusCode).toBe(403);
  });

  it("isolates Edge machine, Host management, Viewer and internal trust domains", async () => {
    const enrollment = built.edgeAuthService.enroll({
      displayName: "SimpleServer",
      softwareVersion: "0.1.0",
    });
    const machineAuthorization = `Bearer ${enrollment.token}`;
    const viewer = await login("Simple", viewerPassword);
    const host = await login("Host", hostPassword);

    for (const url of [
      "/api/v1/admin/edge/summary",
      "/api/v1/admin/edge/catalog",
      "/api/v1/admin/edge/transfers",
      "/api/v1/admin/edge/cache",
      "/api/v1/admin/program",
      "/api/v1/admin/events",
    ]) {
      const response = await built.app.inject({
        method: "GET",
        url,
        headers: { cookie: viewer.cookie, origin },
      });
      expect(response.statusCode, url).toBe(403);
    }

    const hostWithoutCsrf = await built.app.inject({
      method: "POST",
      url: "/api/v1/admin/program",
      headers: { cookie: host.cookie, origin },
      payload: {},
    });
    expect(hostWithoutCsrf.statusCode).toBe(401);
    const refreshUrl = `/api/v1/admin/edge/agents/${enrollment.agentId}/catalog/refresh`;
    const viewerRefresh = await built.app.inject({
      method: "POST",
      url: refreshUrl,
      headers: {
        cookie: viewer.cookie,
        origin,
        "x-csrf-token": viewer.csrfToken,
      },
      payload: {},
    });
    const crossOriginRefresh = await built.app.inject({
      method: "POST",
      url: refreshUrl,
      headers: {
        cookie: host.cookie,
        origin: "https://evil.example",
        "x-csrf-token": host.csrfToken,
      },
      payload: {},
    });
    const missingCsrfRefresh = await built.app.inject({
      method: "POST",
      url: refreshUrl,
      headers: { cookie: host.cookie, origin },
      payload: {},
    });
    expect(viewerRefresh.statusCode).toBe(403);
    expect(crossOriginRefresh.statusCode).toBe(403);
    expect(missingCsrfRefresh.statusCode).toBe(401);
    const cookieCannotActAsMachine = await built.app.inject({
      method: "POST",
      url: "/api/v1/edge/v1/heartbeat",
      headers: { cookie: host.cookie, origin },
      payload: {},
    });
    expect(cookieCannotActAsMachine.statusCode).toBe(401);
    const machineCanUseOnlyMachineRoute = await built.app.inject({
      method: "POST",
      url: "/api/v1/edge/v1/heartbeat",
      headers: {
        authorization: machineAuthorization,
        origin: "https://untrusted-machine-origin.example",
      },
      payload: {
        protocolVersion: 1,
        softwareVersion: "0.1.0",
        capabilities: {},
      },
    });
    expect(machineCanUseOnlyMachineRoute.statusCode).toBe(204);
    const machineCannotUseHostRoute = await built.app.inject({
      method: "GET",
      url: "/api/v1/admin/edge/summary",
      headers: { authorization: machineAuthorization },
    });
    expect(machineCannotUseHostRoute.statusCode).toBe(401);
    const machineCannotUseInternalRoute = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/edge/reconcile",
      headers: { authorization: machineAuthorization },
      payload: {},
    });
    expect(machineCannotUseInternalRoute.statusCode).toBe(401);
  });

  it("retires legacy auth and emits a password-manager compatible cookie", async () => {
    const legacy = await built.app.inject({
      method: "POST",
      url: "/api/v1/admin/login",
      headers: { origin },
      payload: { code: "000000" },
    });
    expect(legacy.statusCode).toBe(410);
    const response = await built.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { origin },
      payload: { username: "Host", password: hostPassword },
    });
    const cookie = String(response.headers["set-cookie"]);
    expect(cookie).toContain("__Host-sw_session=");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("A02/A05/A08/A10 rejects forged media and internal credentials", async () => {
    const noInternalToken = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/outbox/claim",
      payload: { workerId: "attacker" },
    });
    const forgedMediaToken = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/mediamtx/auth",
      payload: { token: "forged", action: "read", path: "program" },
    });
    const metadataAddress = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/imports/sftp",
      headers: { "x-internal-token": internalToken },
      payload: {
        filename: "metadata.mp4",
        filePath: "http://169.254.169.254/latest/meta-data",
        bytes: 1,
      },
    });
    expect(noInternalToken.statusCode).toBe(401);
    expect(forgedMediaToken.statusCode).toBe(401);
    expect(metadataAddress.statusCode).toBe(400);
  });
});

async function login(username: string, password: string) {
  const response = await built.app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { origin },
    payload: { username, password },
  });
  expect(response.statusCode).toBe(200);
  return {
    cookie: readCookie(response, "__Host-sw_session"),
    csrfToken: response.json<{ csrfToken: string }>().csrfToken,
  };
}

function readCookie(
  response: { headers: Record<string, string | string[] | number | undefined> },
  name: string,
): string {
  const header = response.headers["set-cookie"];
  const values = Array.isArray(header)
    ? header
    : typeof header === "string"
      ? [header]
      : [];
  const cookie = values.find((value) => value.startsWith(`${name}=`));
  if (!cookie) throw new Error(`missing cookie ${name}`);
  return cookie.split(";", 1)[0] ?? "";
}
