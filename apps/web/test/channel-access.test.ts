import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelIntent,
  setChannelIntent,
  requestChannel,
} from "../src/channel-access.js";
import { memberForIdentity } from "../src/voice/policy.js";
import { readPresence } from "../src/use-online-members.js";

const accountId = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const identity = "v3:" + accountId + ":" + other;
const ctx = () => ({ accountId, csrf: "account-csrf" });
const grant = {
  identity,
  accountId,
  members: [{ accountId, id: accountId, nickname: "Me" }],
  url: "wss://local.invalid",
  token: "test-only",
};
const error = (code: string, status = 401) =>
  Response.json({ error: { code } }, { status });
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("account voice without a screening", () => {
  it("shows each online account once and ignores snapshots for other tabs or malformed members", () => {
    const self = { accountId, nickname: "Me" };
    const peer = { accountId: other, nickname: "Peer" };
    const roster = (...members: unknown[]) =>
      readPresence(JSON.stringify({ members }), accountId);
    expect(roster(self, peer, self)).toEqual([self, peer]);
    expect(roster(peer)).toBeNull();
    expect(roster(self, { ...peer, accountId: "invalid" })).toBeNull();
    expect(roster(self, { ...peer, nickname: " " })).toBeNull();
    expect(roster(self, null)).toBeNull();
  });
  it("recovers only the voice CSRF and never visits a room or admission endpoint", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(error("CSRF_INVALID"))
      .mockResolvedValueOnce(
        Response.json({ account: { id: accountId }, csrfToken: "voice-only" }),
      )
      .mockResolvedValueOnce(Response.json(grant));
    vi.stubGlobal("fetch", fetch);
    await expect(
      requestChannel(
        accountId,
        { action: "credentials", previousIdentity: identity },
        ctx,
      ),
    ).resolves.toEqual(grant);
    expect(fetch.mock.calls.map((row) => String(row[0]))).toEqual([
      "/api/v1/voice/credentials",
      "/api/v1/voice/session",
      "/api/v1/voice/credentials",
    ]);
    const opts = fetch.mock.calls[2]?.[1] as RequestInit;
    expect(new Headers(opts.headers).get("x-csrf-token")).toBe("voice-only");
    expect(opts.body).toBe(
      JSON.stringify({ accountId, previousIdentity: identity }),
    );
    expect(ctx().csrf).toBe("account-csrf");
  });
  it("a stale grant never becomes a fresh takeover", async () => {
    const fetch = vi.fn().mockResolvedValue(error("VOICE_REPLACED", 409));
    vi.stubGlobal("fetch", fetch);
    await expect(
      requestChannel(
        accountId,
        { action: "credentials", previousIdentity: identity },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "VOICE_REPLACED" });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("cancels a late grant after a local logout", async () => {
    const ctrl = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        ctrl.abort();
        return Promise.resolve(Response.json(grant));
      }),
    );
    await expect(
      requestChannel(accountId, { action: "credentials" }, ctx, ctrl.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("refuses a change of account while recovering a credential", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(error("CSRF_INVALID"))
      .mockResolvedValueOnce(
        Response.json({ account: { id: other }, csrfToken: "other" }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      requestChannel(accountId, { action: "leave", identity }, ctx),
    ).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("removes only the selected lease, not the acting host or a replacement", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(error("CSRF_INVALID"))
      .mockResolvedValueOnce(
        Response.json({ account: { id: accountId }, csrfToken: "renewed" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const target = "v3:" + other + ":" + accountId;
    await requestChannel(
      accountId,
      { action: "remove", accountId: other, identity: target },
      ctx,
    );
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      "/api/v1/voice/remove",
      "/api/v1/voice/session",
      "/api/v1/voice/remove",
    ]);
    for (const i of [0, 2]) {
      const body = fetch.mock.calls[i]![1]?.body;
      if (typeof body !== "string")
        throw new Error("Expected JSON request body");
      expect(JSON.parse(body)).toEqual({ accountId: other, identity: target });
    }
  });
  it("leaves only the specific generation, not the whole account or a screening room", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    await requestChannel(accountId, { action: "leave", identity }, ctx);
    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/voice/leave",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ accountId, identity }),
      }),
    );
  });
  it("maps only the signed-in roster and a complete generation", () => {
    expect(memberForIdentity(identity, grant.members)).toBe(grant.members[0]);
    for (const invalid of [
      identity + ":extra",
      "v3:" + other + ":" + accountId,
      "v3:" + accountId + ":unknown",
      "v3:" + accountId,
    ])
      expect(memberForIdentity(invalid, grant.members)).toBeUndefined();
    expect(
      memberForIdentity(identity, [{ accountId, id: other, nickname: "Me" }]),
    ).toBeUndefined();
  });
  it("keeps the tab's explicit opt-out; a new login clears that choice", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      setItem: (k: string, v: string) => values.set(k, v),
      getItem: (k: string) => values.get(k),
      removeItem: (k: string) => values.delete(k),
    });
    setChannelIntent(accountId, identity);
    expect(channelIntent(accountId)).toBe(identity);
    expect(channelIntent(other)).toBeNull();
    setChannelIntent(accountId, "left");
    expect(channelIntent(accountId)).toBe("left");
    setChannelIntent(accountId, null);
    expect(channelIntent(accountId)).toBeNull();
  });
});
