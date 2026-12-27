import { afterEach, it, expect, vi } from "vitest";
import { requestInSeat } from "../src/pages/room/seat-request.js";

const refused = () =>
  Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 });
function fixture(host = true) {
  const account = {
    id: "account1",
    role: host ? ("host" as const) : ("viewer" as const),
    username: "demo",
  };
  const seat = {
    account,
    roomId: "room1",
    memberId: "m1",
    stamp: "lease-one",
    accept: vi.fn(),
    current: vi.fn(() => true),
  };
  const bootstrap = {
    account,
    seatStamp: seat.stamp,
    memberId: seat.memberId,
    csrfToken: "fresh",
    snapshot: {
      roomId: seat.roomId,
      hostMemberId: host ? seat.memberId : "host",
      status: "active",
      members: [
        {
          id: seat.memberId,
          accountId: account.id,
          role: host ? "host" : "member",
        },
      ],
      mode: "live",
      revision: 42,
    },
  };
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetch);
  const abort = new AbortController();
  return { fetch, seat, bootstrap, abort };
}
afterEach(() => vi.unstubAllGlobals());

it("recovers one rejected close on the confirmed lease, keeping the original progress sample", async () => {
  const { fetch, seat, bootstrap, abort } = fixture();
  fetch
    .mockResolvedValueOnce(refused())
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({ status: "closed" }));
  const body = JSON.stringify({ finalProgress: { sequence: 7 } });
  await requestInSeat(seat, { kind: "close", body }, "old", abort.signal);
  expect(
    fetch.mock.calls.map(([url, init]) => [
      url,
      init.method ?? "GET",
      init.body,
    ]),
  ).toEqual([
    ["/api/v1/rooms/room1", "DELETE", body],
    ["/api/v1/rooms/room1/bootstrap", "GET", undefined],
    ["/api/v1/rooms/room1", "DELETE", body],
  ]);
  expect(
    (fetch.mock.calls[1]![1].headers as Headers).get("x-expected-seat"),
  ).toBe(seat.stamp);
  expect((fetch.mock.calls[2]![1].headers as Headers).get("x-csrf-token")).toBe(
    "fresh",
  );
});
it.each([
  "aborted",
  "offline",
  "timeout",
  "500",
  "forbidden",
  "other401",
  "missingLease",
])("does not retry after %s", async (kind) => {
  const { fetch, seat, abort } = fixture();
  if (kind === "offline" || kind === "timeout")
    fetch.mockRejectedValueOnce(new Error(kind));
  else if (kind === "aborted") abort.abort();
  else
    fetch.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: kind === "other401" ? "UNAUTHORIZED" : "CSRF_INVALID",
          },
        },
        { status: kind === "forbidden" ? 403 : kind === "500" ? 500 : 401 },
      ),
    );
  await expect(
    requestInSeat(
      { ...seat, stamp: kind === "missingLease" ? null : seat.stamp },
      { kind: "close" },
      "old",
      abort.signal,
    ),
  ).rejects.toThrow();
  expect(fetch.mock.calls.length).toBe(kind === "aborted" ? 0 : 1);
});
it.each([
  "takeover",
  "otherAccount",
  "closed",
  "unmounted",
  "wrongMember",
  "staleLive",
  "roleChanged",
])("does not issue another credential after %s", async (kind) => {
  const { fetch, seat, bootstrap, abort } = fixture(false);
  if (kind === "takeover") bootstrap.seatStamp = "another";
  if (kind === "otherAccount")
    bootstrap.account = { ...bootstrap.account, id: "other" };
  if (kind === "closed") bootstrap.snapshot.status = "closed";
  if (kind === "wrongMember") bootstrap.memberId = "other";
  if (kind === "staleLive") bootstrap.snapshot.revision++;
  if (kind === "roleChanged") bootstrap.snapshot.hostMemberId = seat.memberId;
  fetch.mockResolvedValueOnce(refused()).mockImplementationOnce(() => {
    if (kind === "unmounted") seat.current.mockReturnValue(false);
    return Promise.resolve(Response.json(bootstrap));
  });
  await expect(
    requestInSeat(seat, { kind: "watch", revision: 42 }, "old", abort.signal),
  ).rejects.toMatchObject({ code: "SESSION_CHANGED" });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("never repeats a second rejection", async () => {
  const { fetch, seat, bootstrap, abort } = fixture(false);
  fetch
    .mockResolvedValueOnce(refused())
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(refused());
  await expect(
    requestInSeat(seat, { kind: "leave" }, "old", abort.signal),
  ).rejects.toMatchObject({ code: "CSRF_INVALID" });
  expect(fetch).toHaveBeenCalledTimes(3);
});
