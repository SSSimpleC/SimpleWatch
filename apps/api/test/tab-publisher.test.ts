import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import { openDatabase } from "../src/database.js";
import { AuthService } from "../src/services/auth-service.js";
import { EdgeTaskService } from "../src/services/edge-task-service.js";
import { ProgramService } from "../src/services/program-service.js";
import { RoomService } from "../src/services/room-service.js";
import { OutboxService } from "../src/services/outbox-service.js";
import { TransportService } from "../src/services/transport-service.js";

async function setup(withViewer = false) {
  let timestamp = 1_750_000_000_000;
  const now = () => timestamp;
  const db = openDatabase({ databasePath: ":memory:", now });
  onTestFinished(() => {
    db.close();
    vi.unstubAllGlobals();
  });
  const auth = new AuthService(db, now);
  const rooms = new RoomService(
    db,
    new ProgramService(db, new EdgeTaskService(db, now), now),
    now,
  );
  const transport = new TransportService(db, {
    mediaJwtSecret: "test-live-media-secret-at-least-32-bytes",
    obsCredentialEncryptionKey: "test-live-obs-secret-at-least-32-bytes",
    mediaOrigin: "https://watch.example.test",
    livekitApiKey: "test-key",
    livekitApiSecret: "test-livekit-secret-at-least-32-bytes",
    livekitUrl: "wss://watch.example.test/voice",
    mediamtxControlUrl: "http://mediamtx:9997",
    now,
  });
  const password = "tested-web-tab-room-passphrase";
  await auth.provisionAccounts([
    { username: "Host", role: "host", password },
    ...(withViewer
      ? [{ username: "Viewer", role: "viewer" as const, password }]
      : []),
  ]);
  const login = () => auth.login("Host", password, "127.0.0.1");
  const { sessionToken } = await login();
  const host = auth.authenticate(sessionToken);
  const { roomId } = rooms.createAccountRoom(
    host,
    transport.getStablePublishPath(),
  );
  const seat = rooms.authenticate(sessionToken);
  const live = () =>
    rooms.applyCommand(seat, {
      commandId: randomUUID(),
      expectedRevision: rooms.getSnapshot(roomId).revision,
      effectiveAtServerMs: now(),
      command: { kind: "select-live" },
    });
  const obs = transport.getStablePublishCredential(seat);
  const sources = new Map<string, string>();
  const tracks = new Map<string, unknown[]>();
  const sessions = new Set<string>();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: URL) =>
      Promise.resolve(
        url.pathname === "/metrics"
          ? new Response("")
          : url.pathname === "/v3/webrtcsessions/list"
            ? Response.json({
                itemCount: sessions.size,
                items: [...sessions].map((id) => ({ id })),
              })
            : Response.json({
                items: [...sources].map(([name, id]) => ({
                  name,
                  source: { id, type: "webRTCSession" },
                  online: true,
                  available: true,
                  tracks: ["H264", "Opus"],
                  tracks2: tracks.get(name),
                })),
              }),
      ),
    ),
  );
  const issue = async () => {
    const grant = await transport.issueTabCredential(
      seat,
      rooms.getSnapshot(roomId).revision,
    );
    return {
      action: "publish",
      token: grant.token,
      path: new URL(grant.url).pathname.split("/")[2]!,
      id: "tab-id",
    };
  };
  const kicks = () =>
    db
      .prepare(
        "SELECT payload_json FROM service_outbox WHERE kind IN ('mediamtx.kick-sessions','mediamtx.drain-path')",
      )
      .all();
  return {
    outbox: new OutboxService(db, now),
    db,
    rooms,
    transport,
    host,
    roomId,
    seat,
    live,
    obs,
    issue,
    kicks,
    sources,
    tracks,
    sessions,
    auth,
    login,
    sessionToken,
    password,
    advance: (ms: number) => {
      timestamp += ms;
    },
  };
}

describe("room-scoped browser publishing", () => {
  it("binds WHEP to the viewer lease across async issuance, but not to a rotating cookie", async () => {
    const h = await setup(true);
    h.live();
    const login = () => h.auth.login("Viewer", h.password, "127.0.0.1");
    const first = await login();
    h.rooms.getAccountRoomState(h.auth.authenticate(first.sessionToken));
    h.advance(24 * 3600000 + 1);
    const viewer = h.rooms.authenticate(first.sessionToken);
    const rotating = h.transport.issueCredential(viewer, "whep");
    const renewed = h.auth.resume(first.sessionToken);
    const request = {
      token: (await rotating).token,
      path: h.obs.path,
      action: "read",
    };
    await h.transport.authorizeMedia(request);
    const second = await login();
    const pending = h.transport.issueCredential(
      h.rooms.authenticate(renewed.sessionToken),
      "whep",
    );
    h.rooms.takeoverAccountRoom(
      h.auth.authenticate(second.sessionToken),
      h.roomId,
    );
    await expect(pending).rejects.toThrow("观看席位已失效");
    await expect(h.transport.authorizeMedia(request)).rejects.toThrow(
      "观看席位已失效",
    );
    const next = h.rooms.authenticate(second.sessionToken);
    expect(next.memberId).toBe(viewer.memberId);
    const grant = await h.transport.issueCredential(next, "whep");
    await h.transport.authorizeMedia({ ...request, token: grant.token });
  });

  it.each([undefined, "obs-before-reset"])(
    "fences OBS on account reprovisioning with session %s",
    async (id) => {
      const h = await setup();
      h.live();
      const publish = () =>
        h.transport.authorizeMedia({ ...h.obs, action: "publish", id });
      await publish();
      await h.auth.provisionAccounts([
        { username: "Host", role: "host", password: h.password },
      ]);
      const { sessionToken } = await h.login();
      h.rooms.createAccountRoom(h.auth.authenticate(sessionToken), h.obs.path);
      h.rooms.applyCommand(h.rooms.authenticate(sessionToken), {
        commandId: randomUUID(),
        expectedRevision: 0,
        effectiveAtServerMs: 0,
        command: { kind: "select-live" },
      });
      await expect(publish()).rejects.toThrow();
      const closedAt = () =>
        h.db
          .prepare<
            [string],
            { closed_at: number | null }
          >("SELECT closed_at FROM media_transport_sessions WHERE room_id = ?")
          .get(h.roomId)?.closed_at;
      if (id) expect(closedAt()).toBeNull();
      let task = h.outbox.claim("worker")!;
      while (task.kind === "rtc.remove-participant") {
        h.outbox.complete(task.id, task.leaseToken);
        task = h.outbox.claim("worker")!;
      }
      expect(task).toMatchObject({
        kind: "mediamtx.drain-path",
        payload: {
          roomId: h.roomId,
          drainPath: h.obs.path,
          sessionIds: id ? [id] : [],
        },
      });
      h.outbox.complete(task.id, task.leaseToken);
      if (id) expect(closedAt()).toBeTypeOf("number");
      await h.transport.authorizeMedia({
        ...h.obs,
        action: "publish",
        id: "next",
      });
    },
  );

  it("drains the retired OBS path on rotation even without a session ID", async () => {
    const h = await setup();
    h.live();
    const publish = () =>
      h.transport.authorizeMedia({ ...h.obs, action: "publish" });
    await publish();
    const rotated = h.transport.rotateStablePublishCredential();
    const drain = h.outbox.claim("worker")!;
    expect(drain).toMatchObject({
      kind: "mediamtx.drain-path",
      payload: { drainPath: h.obs.path, sessionIds: [] },
    });
    await expect(publish()).rejects.toThrow();
    await h.transport.authorizeMedia({ ...rotated, action: "publish" });
    h.outbox.complete(drain.id, drain.leaseToken);
    await expect(publish()).rejects.toThrow();
  });

  it("requires a fresh live start after an expired host lease", async () => {
    const h = await setup();
    h.live();
    const publish = () =>
      h.transport.authorizeMedia({ ...h.obs, action: "publish" });
    await publish();
    h.advance(8 * 24 * 60 * 60 * 1000);
    expect(() => h.auth.authenticate(h.sessionToken)).toThrow();
    await expect(publish()).rejects.toThrow();
    const { sessionToken } = await h.login();
    const host = h.auth.authenticate(sessionToken);
    h.rooms.takeoverAccountRoom(host, h.roomId);
    const state = h.rooms.getSnapshot(h.roomId);
    expect(state).toMatchObject({ mode: "idle", revision: 2 });
    const drain = h.outbox.claim("worker")!;
    expect(drain).toMatchObject({
      kind: "mediamtx.drain-path",
      payload: { drainPath: h.obs.path },
    });
    h.outbox.complete(drain.id, drain.leaseToken);
    await expect(publish()).rejects.toThrow();
    h.rooms.applyCommand(h.rooms.authenticate(sessionToken), {
      commandId: randomUUID(),
      expectedRevision: state.revision,
      effectiveAtServerMs: 0,
      command: { kind: "select-live" },
    });
    await publish();
  });

  it("only admits OBS while live, even across forced closure and stable path reuse", async () => {
    const h = await setup();
    const publish = () =>
      h.transport.authorizeMedia({ ...h.obs, action: "publish" });
    await expect(publish()).rejects.toThrow();
    h.live();
    await publish();
    h.advance(100);
    h.rooms.closeActiveRoom(h.host.account_id);
    expect(h.kicks()).toHaveLength(1);
    expect(JSON.stringify(h.kicks())).toContain(h.obs.path);
    await expect(publish()).rejects.toThrow();
    h.rooms.createAccountRoom(h.host, h.transport.getStablePublishPath());
    await expect(publish()).rejects.toThrow();
    const next = h.rooms.authenticate(h.sessionToken);
    h.rooms.applyCommand(next, {
      commandId: randomUUID(),
      expectedRevision: 0,
      effectiveAtServerMs: 0,
      command: { kind: "select-live" },
    });
    await expect(publish()).rejects.toThrow();
    await expect(
      h.transport.issueCredential(next, "whep"),
    ).rejects.toMatchObject({ code: "LIVE_DRAINING" });
    expect(await h.transport.getLiveStatus(next.roomId)).toMatchObject({
      state: "offline",
      draining: true,
    });
    expect(fetch).not.toHaveBeenCalled();
    let task = h.outbox.claim("worker");
    while (task && task.kind !== "mediamtx.drain-path") {
      h.outbox.complete(task.id, task.leaseToken);
      task = h.outbox.claim("worker");
    }
    if (!task) throw new Error("missing drain");
    await expect(publish()).rejects.toThrow();
    h.outbox.complete(task.id, task.leaseToken);
    await publish();
  });

  it("invalidates existing OBS readers and denies stale grants after a same-room restart", async () => {
    const h = await setup();
    const read = () => h.transport.issueCredential(h.seat, "whep");
    await expect(read()).rejects.toThrow();
    h.live();
    const old = {
      token: (await read()).token,
      path: h.obs.path,
      action: "read",
      id: "old-reader",
    };
    await h.transport.authorizeMedia(old);
    h.rooms.applyCommand(h.seat, {
      commandId: randomUUID(),
      expectedRevision: 1,
      effectiveAtServerMs: 0,
      command: { kind: "leave-live" },
    });
    expect(JSON.stringify(h.kicks())).toContain("old-reader");
    await expect(h.transport.authorizeMedia(old)).rejects.toThrow();
    h.live();
    const task = h.outbox.claim("worker")!;
    expect(task.kind).toBe("mediamtx.drain-path");
    h.db
      .prepare("UPDATE service_outbox SET state = 'failed' WHERE id = ?")
      .run(task.id);
    await expect(read()).rejects.toThrow();
    expect(h.outbox.claim("worker")).toBeNull();
    h.advance(30_000);
    const retried = h.outbox.claim("worker")!;
    expect(retried.id).toBe(task.id);
    expect(() => h.outbox.complete(task.id, task.leaseToken)).toThrow();
    h.outbox.complete(retried.id, retried.leaseToken);
    await expect(h.transport.authorizeMedia(old)).rejects.toThrow();
    await read();
  });

  it("fences legacy paths only on the next explicit live start", async () => {
    const h = await setup();
    h.db
      .prepare("UPDATE broadcast_credentials SET created_at = created_at - 1")
      .run();
    expect(h.kicks()).toHaveLength(0);
    h.live();
    expect(h.kicks()).toHaveLength(1);
    const task = h.outbox.claim("worker")!;
    expect(task.kind).toBe("mediamtx.drain-path");
    await expect(h.transport.issueCredential(h.seat, "whep")).rejects.toThrow();
    h.outbox.complete(task.id, task.leaseToken);
    await h.transport.issueCredential(h.seat, "whep");
  });

  it("leaves OBS alone on viewer departure or a rejected host leave", async () => {
    const h = await setup(true);
    h.live();
    const publish = () =>
      h.transport.authorizeMedia({ ...h.obs, action: "publish", id: "obs-id" });
    await publish();
    const viewer = await h.auth.login("Viewer", h.password, "127.0.0.1");
    h.rooms.getAccountRoomState(h.auth.authenticate(viewer.sessionToken));
    h.rooms.leave(h.rooms.authenticate(viewer.sessionToken));
    expect(() => h.rooms.leave(h.seat)).toThrow("主持人");
    expect(h.kicks()).toHaveLength(0);
    await publish();
  });

  it("reserves one concurrent grant and keeps a connecting publisher exclusive", async () => {
    const h = await setup();
    h.live();
    const [one, two] = await Promise.allSettled([h.issue(), h.issue()]);
    expect(two.status).toBe("rejected");
    if (one.status !== "fulfilled") throw new Error("first grant rejected");
    const tab = one.value;
    await h.transport.authorizeMedia(tab);
    h.sessions.add(tab.id);
    await expect(h.issue()).rejects.toMatchObject({ code: "PUBLISH_BUSY" });
    h.sessions.clear();
    const next = await h.issue();
    await h.transport.authorizeMedia({ ...next, id: "new" });
    h.sources.set(next.path, "new");
    expect((await h.transport.getLiveStatus(h.roomId)).state).toBe("online");
    h.sources.clear();
    await expect(h.issue()).resolves.toMatchObject({ path: tab.path });
  });

  it("reclaims a stalled grant and rejects its late authorization", async () => {
    const h = await setup();
    h.live();
    const expired = await h.issue();
    h.advance(10001);
    const latest = await h.issue();
    await expect(h.transport.authorizeMedia(expired)).rejects.toThrow();
    await h.transport.authorizeMedia(latest);
  });
  it("protects a connecting tab from unusable OBS, including before WHIP binds a session", async () => {
    const h = await setup();
    h.live();
    const grant = await h.issue();
    h.sources.set(h.obs.path, "obs-id");
    h.tracks.set(h.obs.path, ["H264"]);
    h.advance(11_000);
    for (const bound of [false, true]) {
      if (bound) await h.transport.authorizeMedia(grant);
      expect(await h.transport.getLiveStatus(h.roomId)).toMatchObject({
        state: "offline",
        sourceType: "tab",
        obsRejected: true,
      });
      await expect(
        h.transport.issueCredential(h.seat, "whep"),
      ).rejects.toMatchObject({ code: "LIVE_SOURCE_PENDING" });
      expect(h.kicks()).toHaveLength(0);
    }
    h.sources.set(grant.path, grant.id);
    expect(await h.transport.getLiveStatus(h.roomId)).toMatchObject({
      state: "online",
      sourceType: "tab",
      obsRejected: true,
    });
  });

  it("reports the OBS issue normally once an unused tab grant expires", async () => {
    const h = await setup();
    h.live();
    await h.issue();
    h.sources.set(h.obs.path, "obs-id");
    h.tracks.set(h.obs.path, ["H264"]);
    h.advance(60_001);
    const status = await h.transport.getLiveStatus(h.roomId);
    expect(status).toMatchObject({
      state: "offline",
      sourceType: "obs",
      hasVideo: true,
      hasAudio: false,
    });
    expect(status).not.toHaveProperty("obsRejected");
    expect(h.kicks()).toHaveLength(0);
  });

  it.each(["H264", "H265"])(
    "keeps tab readers and grants until %s OBS passes all track checks",
    async (codec) => {
      const h = await setup();
      h.live();
      const tab = await h.issue();
      await h.transport.authorizeMedia(tab);
      h.sources.set(tab.path, tab.id);
      const read = await h.transport.issueCredential(h.seat, "whep");
      const reader = { token: read.token, path: tab.path, action: "read" };
      h.sources.set(h.obs.path, "obs-id");
      for (const tracks of [
        ["VP8", "Opus"],
        ["H265", "G711"],
        ["H265", "H264", "Opus"],
        ["H265", { codec: "Opus", codecProps: { channelCount: 1 } }],
        ["H264", "G711"],
        ["H264", "H264", "Opus"],
        ["H264", "Opus", "Opus"],
        ["H264", { codec: "Opus", codecProps: { channelCount: 1 } }],
      ]) {
        h.tracks.set(h.obs.path, tracks);
        const status = await h.transport.getLiveStatus(h.roomId);
        expect(status).toMatchObject({
          state: "online",
          sourceType: "tab",
          videoCodec: "H264",
          audioCodec: "Opus",
          obsRejected: true,
        });
        expect(JSON.stringify(status)).not.toContain(h.obs.path);
        await h.transport.authorizeMedia(reader);
        expect(await h.transport.issueCredential(h.seat, "whep")).toMatchObject(
          {
            path: tab.path,
          },
        );
        expect(h.kicks()).toHaveLength(0);
      }
      h.tracks.set(h.obs.path, [
        codec,
        { codec: "Opus", codecProps: { channelCount: 2 } },
      ]);
      const status = await h.transport.getLiveStatus(h.roomId);
      expect(status).toMatchObject({
        state: "online",
        sourceType: "obs",
        videoCodec: codec,
      });
      expect(status).not.toHaveProperty("obsRejected");
      await expect(h.transport.authorizeMedia(reader)).rejects.toThrow();
      expect(await h.transport.issueCredential(h.seat, "whep")).toMatchObject({
        path: h.obs.path,
      });
      expect(h.kicks()).toHaveLength(1);
      expect(JSON.stringify(h.kicks())).toContain(tab.id);
    },
  );

  it("withdraws a pending grant when OBS comes online before the first frame", async () => {
    const h = await setup();
    h.live();
    const grant = await h.issue();
    h.sources.set(h.obs.path, "obs-id");
    expect((await h.transport.getLiveStatus(h.roomId)).sourceType).toBe("obs");
    await expect(h.transport.authorizeMedia(grant)).rejects.toThrow();
    expect(h.kicks()).toHaveLength(0);
  });

  it("requires the current host, live revision and an unoccupied source", async () => {
    const h = await setup();
    await expect(h.issue()).rejects.toThrow();
    const version = h.live().revision;
    await expect(
      h.transport.issueTabCredential({ ...h.seat, role: "member" }, version),
    ).rejects.toThrow();
    await expect(
      h.transport.issueTabCredential(
        { ...h.seat, sessionHash: "changed" },
        version,
      ),
    ).rejects.toThrow();
    await expect(
      h.transport.issueTabCredential(h.seat, version - 1),
    ).rejects.toThrow();
    h.sources.set(h.obs.path, "obs-id");
    await expect(h.issue()).rejects.toThrow();
    h.sources.clear();
    const tab = await h.issue();
    expect(tab.path).not.toBe(h.obs.path);
    await expect(
      h.transport.authorizeMedia({ ...tab, path: h.obs.path }),
    ).rejects.toThrow();
    await h.transport.authorizeMedia({ ...tab, id: undefined });
    await h.transport.authorizeMedia(tab);
    await h.transport.authorizeMedia(tab);
    await expect(
      h.transport.authorizeMedia({ ...tab, id: "replay" }),
    ).rejects.toThrow();
    h.advance(61000);
    await expect(h.transport.authorizeMedia(tab)).rejects.toThrow();
  });

  it("treats an unavailable source as temporary, without issuing a reader grant", async () => {
    const h = await setup();
    h.live();
    const tab = await h.issue();
    await h.transport.authorizeMedia(tab);
    const grants = () =>
      h.db
        .prepare("SELECT count(*) AS n FROM token_jti WHERE kind='media'")
        .get();
    const before = grants();
    await expect(
      h.transport.issueCredential(h.seat, "whep"),
    ).rejects.toMatchObject({ code: "LIVE_SOURCE_PENDING", statusCode: 409 });
    expect(grants()).toEqual(before);
    h.sources.set(tab.path, tab.id);
    expect(await h.transport.issueCredential(h.seat, "whep")).toMatchObject({
      path: tab.path,
    });
  });

  it("routes only the registered tab after expiry and cookie rotation; OBS has priority", async () => {
    const h = await setup();
    h.live();
    const tab = await h.issue();
    await h.transport.authorizeMedia(tab);
    h.sources.set(tab.path, "not-the-authorized-id");
    expect((await h.transport.getLiveStatus(h.roomId)).state).toBe("offline");
    h.sources.set(tab.path, tab.id);
    h.advance(24 * 3600000 + 1);
    const renewed = h.auth.resume(h.sessionToken);
    expect(renewed.sessionToken).toBeTruthy();
    const seat = h.rooms.authenticate(renewed.sessionToken);
    expect((await h.transport.getLiveStatus(h.roomId)).sourceType).toBe("tab");
    const read = await h.transport.issueCredential(seat, "whep");
    expect(read).toMatchObject({ path: tab.path });
    const request = {
      token: read.token,
      action: "read",
      path: tab.path,
      id: "read-id",
    };
    const calls = vi.mocked(fetch).mock.calls.length;
    await h.transport.authorizeMedia(request);
    expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    h.sources.set(h.obs.path, "obs-id");
    expect((await h.transport.getLiveStatus(h.roomId)).sourceType).toBe("obs");
    expect(await h.transport.issueCredential(seat, "whep")).toMatchObject({
      path: h.obs.path,
    });
    await expect(h.transport.authorizeMedia(request)).rejects.toThrow();
    expect(h.kicks()).toHaveLength(1);
    expect(JSON.stringify(h.kicks())).toContain("tab-id");
    expect(JSON.stringify(h.kicks())).not.toContain("obs-id");
    h.sources.delete(h.obs.path);
    expect((await h.transport.getLiveStatus(h.roomId)).state).toBe("offline");
    const renew = () =>
      h.transport.issueTabCredential(
        seat,
        h.rooms.getSnapshot(h.roomId).revision,
      );
    await expect(renew()).rejects.toMatchObject({ code: "PUBLISH_BUSY" });
    h.sources.clear();
    expect((await renew()).url).toContain(tab.path);
  });

  it.each(["new revision", "logout", "takeover", "close"] as const)(
    "invalidates a shared tab on %s",
    async (reason) => {
      const h = await setup();
      h.live();
      const tab = await h.issue();
      await h.transport.authorizeMedia(tab);
      h.sources.set(tab.path, tab.id);
      const read = await h.transport.issueCredential(h.seat, "whep");
      await h.transport.authorizeMedia({
        token: read.token,
        path: tab.path,
        action: "read",
        id: "read-id",
      });
      await h.transport.authorizeMedia({
        token: h.obs.token,
        path: h.obs.path,
        action: "publish",
        id: "obs-id",
      });
      if (reason === "logout") h.rooms.releaseAccountSession(h.host);
      if (reason === "new revision") {
        const revision = h.rooms.getSnapshot(h.roomId).revision;
        expect(h.live).toThrow("房间已在直播模式");
        expect(h.kicks()).toHaveLength(0);
        h.rooms.applyCommand(h.seat, {
          commandId: randomUUID(),
          expectedRevision: revision,
          effectiveAtServerMs: 0,
          command: { kind: "leave-live" },
        });
      }
      if (reason === "takeover")
        h.rooms.takeoverAccountRoom(
          h.auth.authenticate((await h.login()).sessionToken),
        );
      if (reason === "close") h.rooms.closeByHost(h.seat);
      await expect(h.transport.authorizeMedia(tab)).rejects.toThrow();
      const kicks = JSON.stringify(h.kicks());
      expect(kicks).toContain("tab-id");
      if (reason !== "takeover") {
        expect(kicks).toContain("obs-id");
        expect(kicks).toContain("read-id");
        if (reason === "logout") {
          h.rooms.getAccountRoomState(h.host);
          expect(h.rooms.getSnapshot(h.roomId).mode).toBe("idle");
        }
        await expect(
          h.transport.authorizeMedia({
            ...h.obs,
            action: "publish",
            id: "retry",
          }),
        ).rejects.toThrow();
      }
    },
  );
});
