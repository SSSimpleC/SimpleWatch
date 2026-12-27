import { afterEach, it, expect, vi } from "vitest";
import { refreshSeat } from "../src/refresh-seat.js";
import { invalidateSessionOperations } from "../src/session-generation.js";

function fixture() {
  const fetch = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockImplementation(() =>
      Promise.resolve(Response.json({ csrfToken: "fresh" })),
    );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

it("shares only overlapping same-seat reads across voice and live; a cancellation is private", async () => {
  const fetch = fixture();
  const one = new AbortController();
  const two = new AbortController();
  const first = refreshSeat("A", "seat", one.signal);
  const second = refreshSeat("A", "seat", two.signal);
  expect(fetch).toHaveBeenCalledTimes(1);
  one.abort();
  expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(false);
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  await expect(second).resolves.toEqual({ csrfToken: "fresh" });
  await refreshSeat("A", "seat", two.signal);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("aborts orphaned fetches immediately and permits a new read", async () => {
  const fetch = fixture();
  const first = new AbortController();
  const second = new AbortController();
  const pending = [first, second].map((c) =>
    refreshSeat("A", "stamp", c.signal),
  );
  first.abort();
  second.abort();
  expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  const next = refreshSeat("A", "stamp", new AbortController().signal);
  await Promise.all(
    pending.map(async (p) => {
      await expect(p).rejects.toMatchObject({ name: "AbortError" });
    }),
  );
  await expect(next).resolves.toEqual({ csrfToken: "fresh" });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("never merges across a stamp, room or local identity boundary", async () => {
  const fetch = fixture();
  const { signal } = new AbortController();
  const before = [
    refreshSeat("A", "stamp", signal),
    refreshSeat("A", "other", signal),
    refreshSeat("B", "stamp", signal),
  ];
  invalidateSessionOperations();
  await Promise.all([...before, refreshSeat("A", "stamp", signal)]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("does not cache failure or hold on to the old signal", async () => {
  const fetch = fixture().mockRejectedValueOnce(
    new TypeError("connection lost"),
  );
  const { signal } = new AbortController();
  const recovered = () => refreshSeat("A", "stamp", signal);
  const results = await Promise.allSettled([recovered(), recovered()]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  await expect(recovered()).resolves.toEqual({ csrfToken: "fresh" });
  expect(fetch).toHaveBeenCalledTimes(2);
});
