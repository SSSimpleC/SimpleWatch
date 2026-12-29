import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { decodeJwt } from "jose";
import { AccessToken } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v7 as uuidv7 } from "uuid";

import { VOICE_CHANNEL_ID } from "../src/services/account-voice.js";
import { buildApp, type BuiltApp } from "../src/app.js";
import {
  getRtcLease,
  parseRtcIdentity,
  rtcIdentity,
} from "../src/services/rtc-identity.js";

const origin = "https://watch.example.test";
const internalToken = "voice-regression-internal-token-32-bytes";
const password = "voice-test-password-24-characters";
let built: BuiltApp;
let root: string;
let now: number;
let roomId: string;
let hostToken: string;
const rtcRequest = vi.fn<typeof fetch>();
const connected = new Map<string, string>();

beforeEach(async () => {
  connected.clear();
  rtcRequest.mockReset().mockImplementation((url, init) => {
    const path = url instanceof URL ? url.pathname : "";
    if (path.endsWith("/CreateRoom") && typeof init?.body === "string")
      return Promise.resolve(new Response(init.body));
    if (path.endsWith("/RemoveParticipant") && typeof init?.body === "string") {
      const { identity } = JSON.parse(init.body) as { identity: string };
      connected.delete(identity);
      return Promise.resolve(Response.json({}));
    }
    if (path.endsWith("/ListParticipants"))
      return Promise.resolve(
        Response.json({
          participants: [...connected].map(([identity, sid]) => ({
            identity,
            sid,
          })),
        }),
      );
    throw new Error("Unexpected media request");
  });
  vi.stubGlobal("fetch", rtcRequest);
  now = 1_750_000_000_000;
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/voice-api-"));
  built = await buildApp({
    databasePath: join(root, "test.sqlite3"),
    migrationsPath: resolve("migrations"),
    publicOrigin: origin,
    livekitInternalUrl: "http://livekit.test:7880",
    internalHookToken: internalToken,
    mediaRoot: join(root, "media"),
    uploadRoot: join(root, "uploads"),
    inboxRoot: join(root, "inbox"),
    subtitleRoot: join(root, "subtitles"),
    now: () => now,
    authFailureDelay: () => Promise.resolve(),
  });
  await built.authService.provisionAccounts([
    { username: "Host", role: "host", password },
    { username: "Viewer", role: "viewer", password },
  ]);
  const host = await login("Host");
  hostToken = host.sessionToken;
  roomId = built.roomService.createAccountRoom(host.session).roomId;
});

afterEach(async () => {
  await built.app.close();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

async function login(username = "Viewer") {
  const logged = await built.authService.login(username, password, "127.0.0.1");
  return {
    ...logged,
    session: built.authService.authenticate(logged.sessionToken),
  };
}

async function joinViewer() {
  const logged = await login();
  const entry = built.roomService.enterAccountRoom(logged.session);
  if (entry.state !== "room")
    throw new Error(`Unexpected entry ${entry.state}`);
  return { ...logged, memberId: entry.memberId };
}

async function credential(token: string, previousIdentity?: string) {
  return built.voice.join(
    built.authService.authenticate(token),
    previousIdentity,
  );
}

function voiceRequest(
  user: Awaited<ReturnType<typeof login>>,
  body: Record<string, string> = {},
  action = "credentials",
  csrf = user.csrfToken,
) {
  return built.app.inject({
    method: "POST",
    url: `/api/v1/voice/${action}`,
    headers: {
      cookie: `__Host-sw_session=${user.sessionToken}`,
      origin,
      "x-csrf-token": csrf,
    },
    payload: { accountId: user.account.id, ...body },
  });
}

function tokenIdentity(token: string): string {
  const value = decodeJwt(token).sub;
  if (!value) throw new Error("Missing RTC identity");
  return value;
}

function pauseNextProvision() {
  let resume!: () => void;
  const started = new Promise<void>((notify) => {
    rtcRequest.mockImplementationOnce((_url, init) => {
      if (typeof init?.body !== "string")
        throw new Error("Missing CreateRoom body");
      const response = new Response(init.body);
      return new Promise<Response>((resolve) => {
        resume = () => resolve(response);
        notify();
      });
    });
  });
  return { started, resume: () => resume() };
}

function queuedRtcIdentities(): string[] {
  return (
    built.database
      .prepare(
        "SELECT payload_json FROM service_outbox WHERE kind = 'rtc.remove-participant' ORDER BY created_at, id",
      )
      .all() as Array<{ payload_json: string }>
  ).map(
    (row) =>
      (JSON.parse(row.payload_json) as { rtcIdentity: string }).rtcIdentity,
  );
}

async function webhook(identity: string, eventId = `EV_${uuidv7()}`) {
  const body = JSON.stringify({
    id: eventId,
    event: "participant_joined",
    createdAt: Math.floor(now / 1000),
    room: { name: `voice:${VOICE_CHANNEL_ID}` },
    participant: { identity },
  });
  const token = new AccessToken(
    "test-api-key",
    "test-livekit-secret-at-least-32-bytes",
  );
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return built.app.inject({
    method: "POST",
    url: "/api/v1/internal/livekit/webhook",
    headers: {
      authorization: await token.toJwt(),
      "content-type": "application/webhook+json",
    },
    payload: body,
  });
}

describe("voice identity and lifecycle authorization", () => {
  it("keeps a lobby stream on cookie rotation, but never follows a different login", async () => {
    const viewer = await login();
    const other = await login();
    const { identity } = await credential(viewer.sessionToken);
    now += 24 * 60 * 60 * 1000;
    const resumed = built.authService.resume(viewer.sessionToken);
    expect(resumed.sessionToken).toBeTruthy();
    expect(() => built.authService.authenticate(viewer.sessionToken)).toThrow();
    expect(built.authService.refreshStream(viewer.session)).toEqual(
      resumed.session,
    );
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    built.authService.logout(resumed.sessionToken!);
    expect(built.authService.refreshStream(viewer.session)).toBeNull();
    expect(built.authService.refreshStream(other.session)).toBeTruthy();
    expect(queuedRtcIdentities()).toContain(identity);
  });

  it("honors an in-flight logout with a rotated cookie only for its original login", async () => {
    const first = await joinViewer();
    const { identity } = await credential(first.sessionToken);
    connected.set(identity, "PA_rotating");
    const other = await login();
    now += 24 * 60 * 60 * 1000;
    const rotated = built.authService.resume(first.sessionToken);
    const logout = (csrf: string) =>
      built.app.inject({
        method: "POST",
        url: "/api/v1/auth/logout",
        headers: {
          origin,
          cookie: `__Host-sw_session=${first.sessionToken}`,
          "x-csrf-token": csrf,
        },
        payload: {},
      });
    expect(() => built.authService.authenticate(first.sessionToken)).toThrow();
    expect(() => built.authService.resume(first.sessionToken)).toThrow();
    expect((await voiceRequest(first)).statusCode).toBe(401);
    expect((await logout(other.csrfToken)).statusCode).toBe(401);
    expect(connected.has(identity)).toBe(true);
    expect(built.roomService.authenticate(rotated.sessionToken).memberId).toBe(
      first.memberId,
    );
    now += 59_999;
    const response = await logout(first.csrfToken);
    expect(response.statusCode).toBe(204);
    expect(response.headers["set-cookie"]).toBeDefined();
    expect(() =>
      built.authService.authenticate(rotated.sessionToken),
    ).toThrow();
    expect(built.authService.refreshStream(first.session)).toBeNull();
    expect(getRtcLease(built.database, first.memberId)).toBeUndefined();
    expect(queuedRtcIdentities()).toContain(identity);
    await vi.waitFor(() => expect(connected.has(identity)).toBe(false));
    expect((await logout(first.csrfToken)).statusCode).toBe(401);
    expect(built.authService.authenticate(other.sessionToken).device_id).toBe(
      other.session.device_id,
    );
  });

  it("ends a failed lobby poll without falsely announcing a logout", async () => {
    const viewer = await login();
    const { identity } = await credential(viewer.sessionToken);
    vi.spyOn(built.roomService, "getAccountRoomState").mockImplementationOnce(
      () => {
        throw new Error("database busy");
      },
    );
    const response = await built.app.inject({
      method: "GET",
      url: "/api/v1/lobby/events",
      headers: { cookie: `__Host-sw_session=${viewer.sessionToken}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("session-expired");
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
  });

  it("revokes only the login whose cookie a successful account switch replaces", async () => {
    const viewer = await joinViewer();
    const other = await login();
    const { identity } = await credential(viewer.sessionToken);
    connected.set(identity, "PA_old");
    const switchAccount = (attempt: string) =>
      built.app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: { origin, cookie: `__Host-sw_session=${viewer.sessionToken}` },
        payload: { username: "Host", password: attempt },
      });
    expect((await switchAccount("incorrect-password")).statusCode).toBe(401);
    expect(built.roomService.authenticate(viewer.sessionToken).memberId).toBe(
      viewer.memberId,
    );
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    expect(queuedRtcIdentities()).toEqual([]);
    expect((await switchAccount(password)).statusCode).toBe(200);
    expect(() => built.authService.authenticate(viewer.sessionToken)).toThrow();
    expect(built.authService.authenticate(other.sessionToken)).toEqual(
      other.session,
    );
    expect(built.authService.authenticate(hostToken).role).toBe("host");
    expect(queuedRtcIdentities()).toContain(identity);
    await vi.waitFor(() => expect(connected.has(identity)).toBe(false));
  });

  it("rolls back both sides of an account switch if admission fails", async () => {
    const { identity } = await credential(hostToken);
    vi.spyOn(built.roomService, "takeoverAccountRoom").mockImplementationOnce(
      () => {
        throw new Error("admission failed");
      },
    );
    const response = await built.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { origin, cookie: `__Host-sw_session=${hostToken}` },
      payload: { username: "Viewer", password },
    });
    expect(response.statusCode).toBe(500);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(
      built.database.prepare("SELECT 1 FROM account_sessions").all(),
    ).toHaveLength(1);
    expect(built.roomService.authenticate(hostToken).role).toBe("host");
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    expect(queuedRtcIdentities()).toEqual([]);
  });

  it("does not evict A when B cancels while its voice ticket is being signed", async () => {
    const a = await login();
    const b = await login();
    const { identity } = await credential(a.sessionToken);
    const gate = pauseNextProvision();
    let cancelled = false;
    const pending = built.voice.join(b.session, undefined, () => cancelled);
    await gate.started;
    cancelled = true;
    gate.resume();
    await expect(pending).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    expect(queuedRtcIdentities()).toEqual([]);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
  });

  it("allows six accounts without a screening, with no queue or screening privileges", async () => {
    built.roomService.closeByHost(built.roomService.authenticate(hostToken));
    const usernames = ["Host", "Viewer", "B", "C", "D", "E"];
    await built.authService.provisionAccounts(
      usernames.map((username) => ({
        username,
        role: username === "Host" ? "host" : "viewer",
        password,
      })),
    );
    const ids: string[] = [];
    for (const username of [...usernames].reverse()) {
      const account = await login(username);
      const reply = await voiceRequest(account);
      expect(reply.statusCode).toBe(200);
      expect(reply.headers["cache-control"]).toContain("no-store");
      const voice = reply.json<{
        identity: string;
        members: unknown[];
        token: string;
      }>();
      expect(voice.members).toHaveLength(6);
      expect(tokenIdentity(voice.token)).toBe(voice.identity);
      ids.push(voice.identity);
      expect(() =>
        built.roomService.authenticate(account.sessionToken),
      ).toThrow();
    }
    expect(new Set(ids).size).toBe(6);
    const body = rtcRequest.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Missing CreateRoom body");
    expect(JSON.parse(body)).toMatchObject({
      name: `voice:${VOICE_CHANNEL_ID}`,
      maxParticipants: 6,
    });
    expect(built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, ids)).toEqual([]);
    expect(
      built.database.prepare("SELECT * FROM room_wait_queue").all(),
    ).toEqual([]);
    expect(
      built.database.prepare("SELECT * FROM room_device_leases").all(),
    ).toEqual([]);
  });

  it("rejoins a fresh API process muted, without reviving the pre-restart identity or stealing a slot", async () => {
    const user = await login();
    const hint = "v3:" + user.account.id + ":" + uuidv7();
    for (const previousIdentity of [
      "stale",
      "v3:" + uuidv7() + ":" + uuidv7(),
      hint + ":extra",
    ]) {
      expect((await voiceRequest(user, { previousIdentity })).statusCode).toBe(
        409,
      );
    }
    const response = await voiceRequest(user, { previousIdentity: hint });
    expect(response.statusCode).toBe(200);
    const grant = response.json<{
      listenOnlyOnEntry: boolean;
      identity: string;
    }>();
    expect(grant.listenOnlyOnEntry).toBe(true);
    expect(grant.identity).not.toBe(hint);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [
        hint,
        grant.identity,
      ]),
    ).toEqual([hint]);
    expect(
      (await voiceRequest(user, { previousIdentity: hint })).statusCode,
    ).toBe(409);
    await voiceRequest(user, { identity: grant.identity }, "leave");
    expect(
      (await voiceRequest(user, { previousIdentity: grant.identity }))
        .statusCode,
    ).toBe(409);
  });

  it("fails closed on a five-seat LiveKit channel without changing screening access", async () => {
    const user = await joinViewer();
    rtcRequest.mockResolvedValueOnce(
      Response.json({ name: `voice:${VOICE_CHANNEL_ID}`, maxParticipants: 5 }),
    );
    const denied = await voiceRequest(user);
    expect(denied.statusCode).toBe(503);
    expect(denied.json()).toMatchObject({
      error: { code: "VOICE_UNAVAILABLE" },
    });
    expect(built.roomService.authenticate(user.sessionToken).memberId).toBe(
      user.memberId,
    );
    expect((await voiceRequest(user)).statusCode).toBe(200);
  });

  it("never returns a usable grant when logout races provisioning", async () => {
    const user = await login();
    const pending = credential(user.sessionToken);
    built.authService.logout(user.sessionToken);
    await expect(pending).rejects.toMatchObject({ statusCode: 401 });
    expect(queuedRtcIdentities()).toEqual([]);
  });

  it("preserves A's active SID and identity when B fails provisioning with 503", async () => {
    const a = await login();
    const b = await login();
    const { identity } = await credential(a.sessionToken);
    connected.set(identity, "PA_current_A");
    rtcRequest.mockResolvedValueOnce(
      Response.json({ code: "unavailable", msg: "offline" }, { status: 503 }),
    );
    const failed = await voiceRequest(b);
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toMatchObject({
      error: { code: "VOICE_UNAVAILABLE" },
    });
    expect(connected.get(identity)).toBe("PA_current_A");
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    expect((await webhook(identity)).statusCode).toBe(204);
    expect(queuedRtcIdentities()).toEqual([]);
    expect(rtcRequest).toHaveBeenCalledTimes(2);
    expect((await voiceRequest(b)).statusCode).toBe(200);
    expect(connected.has(identity)).toBe(false);
    expect(queuedRtcIdentities()).toEqual([identity]);
  });

  it("rechecks B's login after signing before removing A", async () => {
    const a = await login();
    const b = await login();
    const { identity } = await credential(a.sessionToken);
    const gate = pauseNextProvision();
    const pending = credential(b.sessionToken);
    await gate.started;
    built.authService.logout(b.sessionToken);
    gate.resume();
    await expect(pending).rejects.toMatchObject({ statusCode: 401 });
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    expect(queuedRtcIdentities()).toEqual([]);
  });

  it("does not restore a released identity from an in-flight reconnect", async () => {
    const a = await login();
    const { identity } = await credential(a.sessionToken);
    const gate = pauseNextProvision();
    const reconnect = credential(a.sessionToken, identity);
    await gate.started;
    expect((await voiceRequest(a, { identity }, "leave")).statusCode).toBe(204);
    gate.resume();
    await expect(reconnect).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([identity]);
    expect(queuedRtcIdentities()).toEqual([identity]);
  });

  it("lets a host without a seat remove only voice, blocking reconnect until a manual join", async () => {
    const host = await login("Host");
    const viewer = await joinViewer();
    const seat = built.roomService.authenticate(viewer.sessionToken);
    const { identity } = await credential(viewer.sessionToken);
    connected.set(identity, "PA_viewer");
    const gate = pauseNextProvision();
    const retry = credential(viewer.sessionToken, identity);
    await gate.started;
    const target = { accountId: viewer.account.id, identity };
    const result = await voiceRequest(
      host,
      target,
      "remove",
      built.authService.voiceCsrf(host.session),
    );
    gate.resume();
    await expect(retry).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    expect(result.statusCode).toBe(204);
    await vi.waitFor(() => expect(connected.has(identity)).toBe(false));
    expect(queuedRtcIdentities()).toEqual([identity]);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([identity]);
    expect(built.roomService.authenticate(viewer.sessionToken)).toEqual(seat);
    expect(
      (await voiceRequest(viewer, { previousIdentity: identity })).statusCode,
    ).toBe(409);
    const joined = await voiceRequest(viewer);
    expect(joined.statusCode).toBe(200);
    const next = joined.json<{ identity: string }>().identity;
    expect(next).not.toBe(identity);
    expect((await voiceRequest(host, target, "remove")).statusCode).toBe(409);
    expect(built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [next])).toEqual(
      [],
    );
    expect(queuedRtcIdentities()).toEqual([identity]);
  });

  it("requires a current host session, same origin, CSRF and a different target account", async () => {
    const host = await login("Host");
    const viewer = await login();
    const self = {
      accountId: host.account.id,
      identity: (await credential(host.sessionToken)).identity,
    };
    const target = {
      accountId: viewer.account.id,
      identity: (await credential(viewer.sessionToken)).identity,
    };
    expect((await voiceRequest(viewer, self, "remove")).statusCode).toBe(403);
    expect((await voiceRequest(host, self, "remove")).statusCode).toBe(403);
    expect(
      (await voiceRequest(host, target, "remove", "stale")).statusCode,
    ).toBe(401);
    const crossOrigin = await built.app.inject({
      method: "POST",
      url: "/api/v1/voice/remove",
      headers: {
        origin: "https://other.example.test",
        cookie: `__Host-sw_session=${host.sessionToken}`,
        "x-csrf-token": host.csrfToken,
      },
      payload: target,
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(
      (await voiceRequest(host, { accountId: target.accountId }, "remove"))
        .statusCode,
    ).toBe(400);
    expect(queuedRtcIdentities()).toEqual([]);
    built.authService.logout(host.sessionToken);
    expect((await voiceRequest(host, target, "remove")).statusCode).toBe(401);
    expect(queuedRtcIdentities()).toEqual([self.identity]);
  });

  it("rejects stale moderation after a handoff and limits attempts separately from joins", async () => {
    const host = await login("Host");
    const a = await login();
    const b = await login();
    const old = await credential(a.sessionToken);
    const current = await credential(b.sessionToken);
    const target = { accountId: b.account.id, identity: current.identity };
    connected.set(current.identity, "PA_winner");
    const mismatched = await voiceRequest(
      host,
      { ...target, accountId: uuidv7() },
      "remove",
    );
    expect(mismatched.statusCode).toBe(409);
    for (let i = 1; i < 20; i++) {
      const stale = await voiceRequest(
        host,
        { ...target, identity: old.identity },
        "remove",
      );
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({
        error: { code: "VOICE_TARGET_CHANGED" },
      });
    }
    expect((await voiceRequest(host, target, "remove")).statusCode).toBe(429);
    expect((await voiceRequest(host)).statusCode).toBe(200);
    expect(queuedRtcIdentities()).toEqual([old.identity]);
    expect(connected.has(current.identity)).toBe(true);
    now += 61_000;
    expect((await voiceRequest(host, target, "remove")).statusCode).toBe(204);
    await vi.waitFor(() => expect(connected.has(current.identity)).toBe(false));
  });

  it("revokes and queues the exact target even if LiveKit cannot remove it immediately", async () => {
    const host = await login("Host");
    const viewer = await login();
    const { identity } = await credential(viewer.sessionToken);
    connected.set(identity, "PA_old");
    rtcRequest.mockRejectedValueOnce(new Error("remove timed out"));
    const target = { accountId: viewer.account.id, identity };
    expect((await voiceRequest(host, target, "remove")).statusCode).toBe(204);
    expect(queuedRtcIdentities()).toEqual([identity]);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([identity]);
    await vi.waitFor(() => expect(rtcRequest).toHaveBeenCalledTimes(3));
    expect(connected.has(identity)).toBe(true);
    expect((await voiceRequest(viewer)).statusCode).toBe(200);
    expect(connected.has(identity)).toBe(false);
  });

  it("never releases the winning lease on a late takeover response", async () => {
    const a = await login();
    const b = await login();
    const first = await credential(a.sessionToken);
    const gate = pauseNextProvision();
    const slow = credential(b.sessionToken);
    await gate.started;
    const winner = await credential(a.sessionToken, first.identity);
    gate.resume();
    await expect(slow).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    expect(queuedRtcIdentities()).toEqual([first.identity]);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [winner.identity]),
    ).toEqual([]);
  });

  it("rejects a delayed join across an empty -> joined -> released slot and removes a replay", async () => {
    const a = await login();
    const b = await login();
    const gate = pauseNextProvision();
    const slow = credential(a.sessionToken);
    await gate.started;
    const { identity } = await credential(b.sessionToken);
    expect((await voiceRequest(b, { identity }, "leave")).statusCode).toBe(204);
    gate.resume();
    await expect(slow).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    const next = await credential(a.sessionToken);
    connected.set(next.identity, "PA_successor");
    connected.set(identity, "PA_replay");
    expect((await webhook(identity)).statusCode).toBe(204);
    expect([...connected]).toEqual([[next.identity, "PA_successor"]]);
    expect(queuedRtcIdentities()).toEqual([identity, identity]);
  });

  it("withholds the next token while the former participant is still present", async () => {
    const a = await login();
    const b = await login();
    const { identity } = await credential(a.sessionToken);
    connected.set(identity, "PA_old");
    rtcRequest
      .mockResolvedValueOnce(
        Response.json({
          name: `voice:${VOICE_CHANNEL_ID}`,
          maxParticipants: 6,
        }),
      )
      .mockRejectedValueOnce(new Error("remove timed out"));
    expect((await voiceRequest(b)).statusCode).toBe(503);
    expect(connected.has(identity)).toBe(true);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([identity]);
    expect((await voiceRequest(b)).statusCode).toBe(200);
    expect(connected.has(identity)).toBe(false);
  });

  it("sweeps revoked or expired voice-only sessions when a worker polls", async () => {
    const user = await login();
    const { identity } = await credential(user.sessionToken);
    now += 7 * 24 * 60 * 60 * 1000;
    const claimed = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/outbox/claim",
      headers: { "x-internal-token": internalToken },
      payload: { workerId: "voice-expiry" },
    });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json()).toMatchObject({
      kind: "rtc.remove-participant",
      payload: {
        roomId: VOICE_CHANNEL_ID,
        memberId: user.account.id,
        rtcIdentity: identity,
      },
    });
  });

  it("keeps voice CSRF renewal outside screening admission and ordinary CSRF rotation", async () => {
    const user = await login();
    const refresh = await built.app.inject({
      method: "GET",
      url: "/api/v1/voice/session",
      headers: { cookie: `__Host-sw_session=${user.sessionToken}` },
    });
    expect(refresh.statusCode).toBe(200);
    const { csrfToken } = refresh.json<{ csrfToken: string }>();
    const now = built.authService.authenticate(user.sessionToken);
    expect(() =>
      built.authService.requireCsrf(now, user.csrfToken),
    ).not.toThrow();
    expect(() => built.authService.requireCsrf(now, csrfToken)).toThrow();
    expect(
      (await voiceRequest(user, {}, "credentials", csrfToken)).statusCode,
    ).toBe(200);
    expect((await voiceRequest(user, { accountId: uuidv7() })).statusCode).toBe(
      409,
    );
    expect((await voiceRequest(user, { purpose: "whep" })).statusCode).toBe(
      400,
    );
    expect(() => built.roomService.authenticate(user.sessionToken)).toThrow();
    expect(
      built.database.prepare("SELECT * FROM room_wait_queue").all(),
    ).toEqual([]);
  });

  it("denies screening privileges after a kick while keeping independent voice access", async () => {
    const viewer = await joinViewer();
    const host = built.roomService.authenticate(hostToken);
    built.roomService.applyCommand(host, {
      commandId: uuidv7(),
      expectedRevision: 0,
      effectiveAtServerMs: now,
      command: { kind: "select-live" },
    });
    const voice = await credential(viewer.sessionToken);
    const whep = () =>
      built.app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/credentials`,
        headers: {
          cookie: `__Host-sw_session=${viewer.sessionToken}`,
          origin,
          "x-csrf-token": viewer.csrfToken,
        },
        payload: { purpose: "whep" },
      });
    for (let i = 0; i < 20; i++)
      expect(
        (await voiceRequest(viewer, { previousIdentity: "stale" })).statusCode,
      ).toBe(409);
    expect((await voiceRequest(viewer)).statusCode).toBe(429);
    const read = await whep();
    expect(read.statusCode).toBe(200);
    const media = read.json<{ token: string; path: string }>();
    const authorize = (token: string, action = "read") =>
      built.transportService.authorizeMedia({
        action,
        token,
        path: media.path,
      });
    await authorize(media.token);
    await expect(authorize(voice.token)).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(authorize(voice.token, "publish")).rejects.toMatchObject({
      statusCode: 401,
    });
    built.roomService.kickMember(host, viewer.memberId);
    expect((await whep()).statusCode).toBe(401);
    await expect(authorize(media.token)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [voice.identity]),
    ).toEqual([]);
    now += 61_000;
    expect(
      (await voiceRequest(viewer, { previousIdentity: voice.identity }))
        .statusCode,
    ).toBe(200);
    expect((await whep()).statusCode).toBe(401);
  });

  it("prevents automatic handoff loops, cross-device leave and delayed revocations", async () => {
    const a = await login();
    const b = await login();
    const first = (await credential(a.sessionToken)).identity;
    const second = (await credential(b.sessionToken)).identity;
    for (const previousIdentity of [first, second]) {
      const denied = await voiceRequest(a, { previousIdentity });
      expect(denied.statusCode).toBe(409);
      expect(denied.json()).toMatchObject({
        error: { code: "VOICE_REPLACED" },
      });
      expect(
        (await voiceRequest(a, { identity: previousIdentity }, "leave"))
          .statusCode,
      ).toBe(204);
    }
    const third = (await credential(a.sessionToken)).identity;
    expect(new Set([first, second, third]).size).toBe(3);
    expect(queuedRtcIdentities()).toEqual([first, second]);
    expect((await webhook(first, "EV_late_old_A")).statusCode).toBe(204);
    expect((await webhook(first, "EV_late_old_A")).statusCode).toBe(204);
    expect(queuedRtcIdentities()).toEqual([first, second, first]);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [
        first,
        second,
        third,
      ]),
    ).toEqual([first, second]);
    for (let i = 0; i < 2; i++)
      expect(
        (await voiceRequest(a, { identity: third }, "leave")).statusCode,
      ).toBe(204);
    expect(queuedRtcIdentities()).toEqual([first, second, first, third]);
    expect(
      (await voiceRequest(a, { previousIdentity: third })).statusCode,
    ).toBe(409);
    expect(built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [third])).toEqual(
      [third],
    );
  });

  it("prevents a legacy Worker snapshot from kicking every current connection during rollout", async () => {
    const url = "/api/v1/internal/rtc/reconciliation-snapshot";
    expect((await built.app.inject({ method: "GET", url })).statusCode).toBe(
      401,
    );
    const response = await built.app.inject({
      method: "GET",
      url,
      headers: { "x-internal-token": internalToken },
    });
    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({
      error: { code: "RTC_SNAPSHOT_OBSOLETE" },
    });
  });

  it("issues the same microphone and shared-audio grants with stable account mapping", async () => {
    const viewer = await joinViewer();
    const voice = await credential(viewer.sessionToken);
    const identity = tokenIdentity(voice.token);
    expect(identity).toMatch(
      new RegExp(`^v3:${viewer.account.id}:[0-9a-f-]{36}$`),
    );
    expect(voice.memberId).toBe(viewer.account.id);
    expect(voice.members).toContainEqual({
      id: viewer.account.id,
      accountId: viewer.account.id,
      nickname: "Viewer",
    });
    const jwt = decodeJwt(voice.token);
    expect(jwt.video).toMatchObject({
      room: `voice:${VOICE_CHANNEL_ID}`,
      canPublishSources: ["microphone", "screen_share_audio"],
      canSubscribe: true,
      canPublish: true,
      canPublishData: false,
    });
    expect(JSON.parse(jwt.metadata as string)).toEqual({
      version: 3,
      memberId: viewer.account.id,
      accountId: viewer.account.id,
    });
    const bootstrap = await built.app.inject({
      method: "GET",
      url: `/api/v1/rooms/${roomId}/bootstrap`,
      headers: { cookie: `__Host-sw_session=${viewer.sessionToken}` },
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.json()).toMatchObject({
      account: { id: viewer.account.id, username: "Viewer", role: "viewer" },
      memberId: viewer.memberId,
    });
    expect(built.roomService.getSnapshot(roomId).members).toContainEqual(
      expect.objectContaining({
        id: viewer.memberId,
        accountId: viewer.account.id,
      }),
    );
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
    ).toEqual([]);
    expect((await webhook(identity)).statusCode).toBe(204);
    expect(queuedRtcIdentities()).toEqual([]);
  });

  it("binds CSRF recovery to an unchanged lease even if the same device takes the same member back", async () => {
    const a = await joinViewer();
    const bootstrap = (token: string, stamp?: string) =>
      built.app.inject({
        method: "GET",
        url: `/api/v1/rooms/${roomId}/bootstrap`,
        headers: {
          cookie: `__Host-sw_session=${token}`,
          ...(stamp ? { "x-expected-seat": stamp } : {}),
        },
      });
    const first = (await bootstrap(a.sessionToken)).json<{
      seatStamp: string;
    }>();
    expect(first.seatStamp).toMatch(/^[a-f0-9]{64}$/);
    expect((await bootstrap(a.sessionToken, first.seatStamp)).statusCode).toBe(
      200,
    );
    const b = await login();
    built.roomService.takeoverAccountRoom(b.session);
    built.roomService.takeoverAccountRoom(a.session);
    const before = built.roomService.authenticate(a.sessionToken);
    const stale = await bootstrap(a.sessionToken, first.seatStamp);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "SESSION_CHANGED" } });
    expect(built.roomService.authenticate(a.sessionToken).csrfHash).toBe(
      before.csrfHash,
    );
    expect(
      (await bootstrap(a.sessionToken)).json<{ seatStamp: string }>().seatStamp,
    ).not.toBe(first.seatStamp);
  });

  it("scopes studio close recovery to the original active Host device and never closes a replacement lease", async () => {
    const cookie = `__Host-sw_session=${hostToken}`;
    const summary = async (value: string) =>
      (
        await built.app.inject({
          method: "GET",
          url: "/api/v1/admin/active-room",
          headers: { cookie: value },
        })
      ).json<{ id: string; seatStamp: string | null }>();
    const initial = await summary(cookie);
    expect(initial.seatStamp).toMatch(/^[a-f0-9]{64}$/);
    const other = await login("Host");
    expect(
      (await summary(`__Host-sw_session=${other.sessionToken}`)).seatStamp,
    ).toBeNull();
    built.roomService.takeoverAccountRoom(other.session);
    expect((await summary(cookie)).seatStamp).toBeNull();
    built.roomService.takeoverAccountRoom(
      built.authService.authenticate(hostToken),
    );
    const renewed = await summary(cookie);
    expect(renewed.seatStamp).not.toBe(initial.seatStamp);
    const session = (
      await built.app.inject({
        method: "GET",
        url: `/api/v1/rooms/${roomId}/bootstrap`,
        headers: { cookie },
      })
    ).json<{ seatStamp: string; csrfToken: string }>();
    expect(session.seatStamp).toBe(renewed.seatStamp);
    const close = (stamp: string) =>
      built.app.inject({
        method: "PATCH",
        url: `/api/v1/rooms/${roomId}`,
        headers: {
          cookie,
          origin,
          "x-expected-seat": stamp,
          "x-csrf-token": session.csrfToken,
        },
        payload: { close: true },
      });
    expect((await close(initial.seatStamp!)).statusCode).toBe(409);
    expect((await summary(cookie)).id).toBe(roomId);
    expect((await close(session.seatStamp)).statusCode).toBe(200);
  });

  it("preserves the lease epoch on status reads and 24 hour session rotation", async () => {
    const viewer = await joinViewer();
    const original = tokenIdentity(
      (await credential(viewer.sessionToken)).token,
    );
    now += 20;
    built.roomService.getAccountRoomState(viewer.session);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [original]),
    ).toEqual([]);
    now += 24 * 60 * 60 * 1000 + 1;
    const resumed = built.authService.resume(viewer.sessionToken);
    expect(resumed.sessionToken).toBeTruthy();
    built.roomService.getAccountRoomState(resumed.session);
    expect(resumed.session.device_id).toBe(viewer.session.device_id);
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [original]),
    ).toEqual([]);
    expect(queuedRtcIdentities()).toEqual([]);
    expect(
      (await credential(resumed.sessionToken!, original)).identity,
    ).not.toBe(original);
  });

  it("uses monotonic epochs for same-millisecond A to B to A takeover and exact late removals", async () => {
    const a = await joinViewer();
    const aRoomIdentity = built.roomService.authenticate(a.sessionToken);
    const voice = (await credential(a.sessionToken)).identity;
    const seat = () => rtcIdentity(getRtcLease(built.database, a.memberId)!);
    const first = seat();
    const b = await login();
    expect(built.roomService.enterAccountRoom(b.session).state).toBe(
      "taken-over",
    );
    built.roomService.takeoverAccountRoom(b.session);
    const second = seat();
    await expect(
      built.transportService.issueCredential(aRoomIdentity, "whep"),
    ).rejects.toThrow();
    built.roomService.takeoverAccountRoom(a.session);
    const third = seat();
    expect(
      [first, second, third].map(
        (value) => parseRtcIdentity(value)?.leaseEpoch,
      ),
    ).toEqual([now, now + 1, now + 2]);
    expect(new Set([first, second, third]).size).toBe(3);
    expect(queuedRtcIdentities()).toEqual([first, second]);
    expect(built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [voice])).toEqual(
      [],
    );
    expect(
      built.voice.invalidRtcIdentities(roomId, [first, second, third]),
    ).toEqual([first, second, third]);
    expect(queuedRtcIdentities()).not.toContain(voice);
  });

  it.each(["Host", "Viewer"])(
    "revokes %s voice on logout while preserving noncredential browser storage",
    async (username) => {
      const joined = username === "Host" ? null : await joinViewer();
      const token = joined?.sessionToken ?? hostToken;
      const identity = tokenIdentity((await credential(token)).token);
      const session = built.authService.authenticate(token);
      const csrfToken = built.authService.rotateCsrf(session);
      const response = await built.app.inject({
        method: "POST",
        url: "/api/v1/auth/logout",
        headers: {
          cookie: `__Host-sw_session=${token}`,
          origin,
          "x-csrf-token": csrfToken,
        },
      });
      expect(response.statusCode).toBe(204);
      expect(response.headers["clear-site-data"]).toBe('"cache", "cookies"');
      expect(response.headers["set-cookie"]).toContain("__Host-sw_session=");
      expect(queuedRtcIdentities()).toContain(identity);
      expect(
        built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [identity]),
      ).toEqual([identity]);
    },
  );

  it("also revokes direct AuthService logout and account password changes", async () => {
    const viewer = await joinViewer();
    const voice = tokenIdentity((await credential(viewer.sessionToken)).token);
    const hostVoice = tokenIdentity((await credential(hostToken)).token);
    built.authService.logout(hostToken);
    await built.authService.manageAccount({
      username: "Viewer",
      password: "replacement-voice-password-24-chars",
    });
    expect(queuedRtcIdentities()).toEqual(
      expect.arrayContaining([voice, hostVoice]),
    );
    expect(
      built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [voice, hostVoice]),
    ).toEqual([voice, hostVoice]);
  });

  it.each(["leave", "kick", "close", "disable"])(
    "keeps voice through screening changes and revokes on account changes: %s",
    async (operation) => {
      const viewer = await joinViewer();
      const voice = tokenIdentity(
        (await credential(viewer.sessionToken)).token,
      );
      if (operation === "leave")
        built.roomService.leave(
          built.roomService.authenticate(viewer.sessionToken),
        );
      if (operation === "kick")
        built.roomService.kickMember(
          built.roomService.authenticate(hostToken),
          viewer.memberId,
        );
      if (operation === "close")
        built.roomService.closeByHost(
          built.roomService.authenticate(hostToken),
        );
      if (operation === "disable")
        await built.authService.manageAccount({
          username: "Viewer",
          enabled: false,
        });
      expect(queuedRtcIdentities().includes(voice)).toBe(
        operation === "disable",
      );
      expect(
        built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [voice]),
      ).toEqual(operation === "disable" ? [voice] : []);
      expect(getRtcLease(built.database, viewer.memberId)).toBeUndefined();
    },
  );

  it("invalidates expired sessions even when the room and member are still active", async () => {
    const viewer = await joinViewer();
    const voice = tokenIdentity((await credential(viewer.sessionToken)).token);
    now += 7 * 24 * 60 * 60 * 1000 + 1;
    expect(
      built.roomService
        .getSnapshot(roomId)
        .members.some((member) => member.id === viewer.memberId),
    ).toBe(true);
    expect(built.voice.invalidRtcIdentities(VOICE_CHANNEL_ID, [voice])).toEqual(
      [voice],
    );
    expect((await webhook(voice)).statusCode).toBe(204);
    expect(queuedRtcIdentities()).toContain(voice);
  });

  it("validates only the requested live identities behind internal authentication", async () => {
    const viewer = await joinViewer();
    const voice = tokenIdentity((await credential(viewer.sessionToken)).token);
    const old = viewer.memberId;
    const payload = {
      roomId: VOICE_CHANNEL_ID,
      identities: [voice, old, "malformed", old],
    };
    const denied = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/rtc/validate-participants",
      payload,
    });
    expect(denied.statusCode).toBe(401);
    const response = await built.app.inject({
      method: "POST",
      url: "/api/v1/internal/rtc/validate-participants",
      headers: { "x-internal-token": internalToken },
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ invalidIdentities: [old, "malformed"] });
    expect(built.voice.invalidRtcIdentities(uuidv7(), [voice])).toEqual([
      voice,
    ]);
    expect(
      parseRtcIdentity(`v2:${viewer.memberId}:${viewer.session.device_id}:01`),
    ).toBeNull();
    expect(
      parseRtcIdentity(
        `v2:${viewer.memberId}:${viewer.session.device_id}:9007199254740992`,
      ),
    ).toBeNull();
    expect(rtcIdentity(getRtcLease(built.database, viewer.memberId)!)).not.toBe(
      voice,
    );
  });

  it("distinguishes CSRF failure from an invalid session without weakening authentication", async () => {
    const viewer = await joinViewer();
    const request = {
      method: "POST" as const,
      url: "/api/v1/voice/credentials",
      headers: {
        cookie: `__Host-sw_session=${viewer.sessionToken}`,
        origin,
        "x-csrf-token": "stale",
      },
      payload: { accountId: viewer.account.id },
    };
    const badCsrf = await built.app.inject(request);
    expect(badCsrf.statusCode).toBe(401);
    expect(badCsrf.json()).toMatchObject({ error: { code: "CSRF_INVALID" } });
    const badSession = await built.app.inject({
      ...request,
      headers: { ...request.headers, cookie: "__Host-sw_session=invalid" },
    });
    expect(badSession.statusCode).toBe(401);
    expect(badSession.json()).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });
  });

  it("keeps account identifiers stable across different rooms and reprovision revokes old voice", async () => {
    const viewer = await joinViewer();
    const oldVoice = tokenIdentity(
      (await credential(viewer.sessionToken)).token,
    );
    await built.authService.provisionAccounts([
      { username: "Host", role: "host", password },
      { username: "Viewer", role: "viewer", password },
    ]);
    expect(queuedRtcIdentities()).toContain(oldVoice);
    const host = await login("Host");
    roomId = built.roomService.createAccountRoom(host.session).roomId;
    const again = await joinViewer();
    expect(again.account.id).toBe(viewer.account.id);
    expect(again.memberId).not.toBe(viewer.memberId);
    expect(built.roomService.getSnapshot(roomId).members).toContainEqual(
      expect.objectContaining({
        id: again.memberId,
        accountId: viewer.account.id,
      }),
    );
  });
});
