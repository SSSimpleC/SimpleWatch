import { describe, expect, it, onTestFinished } from "vitest";

import { openDatabase } from "../src/database.js";
import { AuthService } from "../src/services/auth-service.js";
import { EdgeTaskService } from "../src/services/edge-task-service.js";
import { ProgramService } from "../src/services/program-service.js";
import { RoomService } from "../src/services/room-service.js";

async function lobby(viewers: string[]) {
  let timestamp = 1_750_000_000_000;
  const now = () => timestamp;
  const database = openDatabase({ databasePath: ":memory:", now });
  onTestFinished(() => {
    database.close();
  });
  // Exercise queue deadlines on the fixture clock, not real login pacing.
  const auth = new AuthService(database, now, undefined, () =>
    Promise.resolve(),
  );
  const tasks = new EdgeTaskService(database, now);
  const rooms = new RoomService(
    database,
    new ProgramService(database, tasks, now),
    now,
  );
  const password = "test-lobby-admission-password";
  await auth.provisionAccounts([
    { username: "Host", role: "host", password },
    ...viewers.map((username) => ({
      username,
      role: "viewer" as const,
      password,
    })),
  ]);

  async function login(username: string) {
    let { sessionToken } = await auth.login(username, password, "127.0.0.1");
    return {
      poll: () => rooms.getAccountRoomState(auth.authenticate(sessionToken)),
      leave: () => rooms.leave(rooms.authenticate(sessionToken)),
      logout: () => auth.logout(sessionToken),
      rotate: () => {
        const next = auth.resume(sessionToken).sessionToken;
        expect(next).toBeTruthy();
        if (next) sessionToken = next;
      },
    };
  }
  const host = await auth.login("Host", password, "127.0.0.1");
  return {
    login,
    create: () => rooms.createAccountRoom(auth.authenticate(host.sessionToken)),
    close: () => rooms.closeByHost(rooms.authenticate(host.sessionToken)),
    kick: (id: string) =>
      rooms.kickMember(rooms.authenticate(host.sessionToken), id),
    hostTakeover: () =>
      rooms.takeoverAccountRoom(auth.authenticate(host.sessionToken)),
    advance: (ms: number) => {
      timestamp += ms;
    },
  };
}

async function fullRoomWithWaiter() {
  const occupants = ["Alice", "Bob", "Carol", "Dave", "Eve"];
  const fixture = await lobby([...occupants, "First", "Later"]);
  const { roomId } = fixture.create();
  const members = await Promise.all(occupants.map(fixture.login));
  for (const member of members) {
    expect(member.poll()).toMatchObject({ state: "room", roomId });
  }
  const first = await fixture.login("First");
  expect(first.poll()).toMatchObject({
    state: "waiting",
    reason: "room-full",
    position: 1,
  });
  return { ...fixture, first, members, roomId };
}

describe("lobby admission", () => {
  it("readmits a viewer after a close even if a previous viewer leaves the next lobby offline", async () => {
    const { login, create, close, advance, hostTakeover } = await lobby([
      "First",
      "Later",
    ]);
    expect(hostTakeover).toThrow("当前没有活动房间");
    create();
    const first = await login("First");
    const later = await login("Later");
    expect(first.poll().state).toBe("room");
    expect(later.poll().state).toBe("room");
    close();
    expect(first.poll()).toMatchObject({ state: "waiting", position: 1 });
    advance(1);
    expect(later.poll()).toMatchObject({ state: "waiting", position: 2 });
    const next = create();
    expect(later.poll()).toMatchObject({ state: "room", roomId: next.roomId });
  });

  it("never removes room-specific leave and kick markers when expiring stale priority", async () => {
    const { login, create, close, kick, advance } = await lobby([
      "First",
      "Later",
    ]);
    create();
    const first = await login("First");
    const later = await login("Later");
    first.poll();
    const seat = later.poll();
    if (seat.state !== "room") throw Error("missing seat");
    first.leave();
    kick(seat.memberId);
    advance(60_000);
    expect(first.poll()).toMatchObject({ reason: "left", position: null });
    expect(later.poll()).toMatchObject({ reason: "removed", position: null });
    close();
    const next = create();
    expect(later.poll()).toMatchObject({ state: "room", roomId: next.roomId });
    expect(first.poll()).toMatchObject({ state: "room", roomId: next.roomId });
  });

  it("keeps order across token rotation and removes priority immediately on logout", async () => {
    const { login, advance } = await lobby(["First", "Later"]);
    const first = await login("First");
    advance(24 * 60 * 60 * 1000 + 1);
    expect(first.poll()).toMatchObject({ position: 1 });
    advance(1);
    const later = await login("Later");
    expect(later.poll()).toMatchObject({ position: 2 });
    first.rotate();
    expect(first.poll()).toMatchObject({ position: 1 });
    first.logout();
    expect(later.poll()).toMatchObject({ position: 1 });
  });

  it("admits the second waiter before the first polls when there are seats for both", async () => {
    const { login, create, advance } = await lobby(["First", "Later"]);
    const first = await login("First");
    expect(first.poll()).toMatchObject({
      state: "waiting",
      reason: "no-room",
      position: 1,
    });
    advance(1_000);
    const later = await login("Later");
    expect(later.poll()).toMatchObject({
      state: "waiting",
      reason: "no-room",
      position: 2,
    });
    const { roomId } = create();
    expect(later.poll()).toMatchObject({ state: "room", roomId });
    expect(first.poll()).toMatchObject({ state: "room", roomId });
  });

  it("reserves the last seat for a waiter who keeps polling", async () => {
    const { first, members, login, advance, roomId } =
      await fullRoomWithWaiter();
    advance(20_000);
    expect(first.poll()).toMatchObject({ state: "waiting", position: 1 });
    advance(15_000);
    members[0]!.leave();
    const later = await login("Later");
    expect(later.poll()).toMatchObject({ state: "waiting", position: 2 });
    expect(first.poll()).toMatchObject({ state: "room", roomId });
    expect(later.poll()).toMatchObject({
      state: "waiting",
      reason: "room-full",
      position: 1,
    });
  });

  it("releases an absent waiter's priority after 30 seconds without revoking their login", async () => {
    const { first, members, login, advance, roomId } =
      await fullRoomWithWaiter();
    advance(30_001);
    members[0]!.leave();
    const later = await login("Later");
    expect(later.poll()).toMatchObject({ state: "room", roomId });
    members[1]!.leave();
    expect(first.poll()).toMatchObject({ state: "room", roomId });
  });
});
