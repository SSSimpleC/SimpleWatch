import { afterEach, describe, expect, it, vi } from "vitest";

import {
  requestShareCredential,
  type TabCredentialContext,
} from "../src/voice-credentials.js";

const expected = {
  accountId: "account-a",
  roomId: "room-a",
  memberId: "member-a",
};
const credential = {
  url: "wss://local.invalid/rtc",
  token: "test-only-opaque-token",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("screen-sharing credential lifecycle", () => {
  it.each([7, 8])(
    "recovers a tab grant only for the selected live revision (%i)",
    async (revision) => {
      let context: TabCredentialContext = { ...expected, csrf: "previous" };
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 }),
        )
        .mockResolvedValueOnce(
          Response.json({
            account: { id: expected.accountId, role: "host", username: "Host" },
            memberId: expected.memberId,
            csrfToken: "new",
            snapshot: {
              roomId: expected.roomId,
              status: "active",
              mode: "live",
              revision,
              hostMemberId: expected.memberId,
            },
          }),
        )
        .mockResolvedValueOnce(Response.json(credential));
      vi.stubGlobal("fetch", fetch);
      const result = requestShareCredential(
        expected,
        new AbortController().signal,
        () => context,
        (b) => {
          context = { ...context, csrf: b.csrfToken };
        },
        7,
      );
      if (revision === 7) {
        await expect(result).resolves.toEqual(credential);
        expect(fetch).toHaveBeenNthCalledWith(
          3,
          "/api/v1/rooms/room-a/live/tab-credential",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ revision: 7 }),
          }),
        );
      } else {
        await expect(result).rejects.toMatchObject({ code: "SESSION_CHANGED" });
        expect(fetch).toHaveBeenCalledTimes(2);
      }
    },
  );
  it("uses the latest token and only retries an explicit CSRF mismatch once", async () => {
    let context: TabCredentialContext = { ...expected, csrf: "old" };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          account: {
            id: expected.accountId,
            username: "Host",
            role: "host",
          },
          memberId: expected.memberId,
          csrfToken: "fresh",
          snapshot: {
            roomId: expected.roomId,
            status: "active",
            mode: "live",
            revision: 7,
            hostMemberId: expected.memberId,
          },
        }),
      )
      .mockResolvedValueOnce(Response.json(credential));
    vi.stubGlobal("fetch", fetch);
    expect(
      await requestShareCredential(
        expected,
        new AbortController().signal,
        () => context,
        (bootstrap) => {
          context = { ...context, csrf: bootstrap.csrfToken };
        },
        7,
      ),
    ).toEqual(credential);
    expect(fetch).toHaveBeenCalledTimes(3);
    const init = fetch.mock.calls[2]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("x-csrf-token")).toBe("fresh");
    expect(init.credentials).toBe("same-origin");
  });

  it("does not re-enter or refresh for invalid seats or arbitrary authorization failure", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }),
      );
    vi.stubGlobal("fetch", fetch);
    const bootstrap = vi.fn();
    await expect(
      requestShareCredential(
        expected,
        new AbortController().signal,
        () => ({ ...expected, csrf: "old" }),
        bootstrap,
        7,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("does not loop when another tab invalidates the refreshed CSRF again", async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 }),
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          account: { id: expected.accountId, username: "Host", role: "host" },
          memberId: expected.memberId,
          snapshot: {
            roomId: expected.roomId,
            status: "active",
            mode: "live",
            revision: 7,
            hostMemberId: expected.memberId,
          },
          csrfToken: "fresh",
        }),
      )
      .mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 }),
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      requestShareCredential(
        expected,
        new AbortController().signal,
        () => ({ ...expected, csrf: "csrf" }),
        () => undefined,
        7,
      ),
    ).rejects.toMatchObject({ code: "CSRF_INVALID" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("rejects a late response after departure instead of opening a stale connection", async () => {
    let context: TabCredentialContext | null = { ...expected, csrf: "csrf" };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        context = null;
        return Promise.resolve(Response.json(credential));
      }),
    );
    await expect(
      requestShareCredential(
        expected,
        new AbortController().signal,
        () => context,
        () => undefined,
        7,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects a bootstrap for another account without applying it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: { code: "CSRF_INVALID" } }, { status: 401 }),
        )
        .mockResolvedValueOnce(
          Response.json({
            account: { id: "other" },
            memberId: expected.memberId,
            snapshot: {
              roomId: expected.roomId,
              status: "active",
              mode: "live",
              revision: 7,
              hostMemberId: expected.memberId,
            },
            csrfToken: "fresh",
          }),
        ),
    );
    const accept = vi.fn();
    await expect(
      requestShareCredential(
        expected,
        new AbortController().signal,
        () => ({ ...expected, csrf: "csrf" }),
        accept,
        7,
      ),
    ).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    expect(accept).not.toHaveBeenCalled();
  });

  it("aborts stalled credential requests after ten seconds", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_path: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Timed out", "AbortError")),
              { once: true },
            );
          }),
      ),
    );
    const result = requestShareCredential(
      expected,
      new AbortController().signal,
      () => ({ ...expected, csrf: "csrf" }),
      () => undefined,
      7,
    );
    const rejected = expect(result).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
