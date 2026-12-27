import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import { openDatabase } from "../src/database.js";
import { AuthService } from "../src/services/auth-service.js";
import { EdgeTaskService } from "../src/services/edge-task-service.js";
import { ProgramService } from "../src/services/program-service.js";
import { RoomService } from "../src/services/room-service.js";
import { TransportService } from "../src/services/transport-service.js";

async function setup() {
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
  await auth.provisionAccounts([{ username: "Host", role: "host", password }]);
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
        "SELECT payload_json FROM service_outbox WHERE kind='mediamtx.kick-sessions'",
      )
      .all();
  return {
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
    sessions,
    auth,
    login,
    sessionToken,
    advance: (ms: number) => {
      timestamp += ms;
    },
  };
}

describe("room-scoped browser publishing", () => {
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
      if (reason === "logout" || reason === "new revision") {
        expect(kicks).not.toContain("obs-id");
        expect(kicks).toContain("read-id");
      }
    },
  );
});
