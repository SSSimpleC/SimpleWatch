import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmAction } from "../src/components/ConfirmAction.js";
import { createObsCredentials } from "../src/pages/room/use-obs-credentials.js";
import { useSession } from "../src/store.js";

vi.mock("../src/components/ConfirmAction.js", () => ({
  confirmAction: vi.fn(),
}));

const original = { url: "https://example.invalid/old/whip", token: "test-old" };
const changed = { url: "https://example.invalid/new/whip", token: "test-new" };
const stall: typeof fetch = (_, init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
  });

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  vi.mocked(confirmAction).mockResolvedValue(true);
  useSession
    .getState()
    .setAccount({ id: "host", username: "Host", role: "host" });
  useSession.getState().setAdminCsrf("csrf");
  const update = vi.fn<Parameters<typeof createObsCredentials>[2]>();
  const current = vi.fn(() => true);
  const owner = createObsCredentials("room", current, update);
  const methods = () =>
    fetcher.mock.calls.map(([, init]) => init?.method ?? "GET");
  return { owner, fetcher, update, current, methods };
}

afterEach(() => {
  useSession.getState().clear();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("OBS host configuration", () => {
  it("bounds each read and only retries on demand", async () => {
    const { owner, fetcher, update } = setup();
    fetcher
      .mockImplementationOnce(stall)
      .mockImplementationOnce(stall)
      .mockResolvedValueOnce(Response.json(original));
    for (const attempt of [1, 2]) {
      const read = owner.retry();
      await owner.retry();
      await vi.advanceTimersByTimeAsync(12_000);
      await read;
      expect(fetcher).toHaveBeenCalledTimes(attempt);
      expect(update.mock.calls.at(-1)?.[0].config).toBeNull();
      expect(update.mock.calls.at(-1)?.[0].error).toContain("重试");
    }
    await owner.retry();
    expect(update).toHaveBeenLastCalledWith({ config: original, error: "" });
  });

  it("hides old keys and verifies a lost rotation response by GET only", async () => {
    const { owner, fetcher, update, methods } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json(original))
      .mockImplementationOnce(stall)
      .mockResolvedValueOnce(Response.json(changed));
    await owner.retry();
    const rotating = owner.rotate();
    await owner.rotate();
    await owner.retry();
    expect(confirmAction).toHaveBeenCalledOnce();
    expect(confirmAction).toHaveBeenCalledWith(
      expect.objectContaining({ requiredText: "重新生成OBS配置" }),
    );
    expect(update).toHaveBeenLastCalledWith({ config: null, error: "" });
    await vi.advanceTimersByTimeAsync(12_000);
    await rotating;
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(fetcher.mock.calls[2]?.[0]).toBe(
      "/api/v1/rooms/room/live/publish-config",
    );
    expect(update).toHaveBeenLastCalledWith({ config: changed, error: "" });
  });

  it.each([false, true])(
    "keeps an unverified key hidden (GET failed: %s)",
    async (failed) => {
      const { owner, fetcher, update, methods } = setup();
      fetcher
        .mockResolvedValueOnce(Response.json(original))
        .mockRejectedValueOnce(new TypeError("response lost"))
        .mockResolvedValueOnce(
          failed
            ? new Response(null, { status: 503 })
            : Response.json(original),
        )
        .mockResolvedValueOnce(Response.json(changed));
      await owner.retry();
      await owner.rotate();
      await owner.rotate();
      expect(update.mock.calls.at(-1)?.[0].config).toBeNull();
      expect(update.mock.calls.at(-1)?.[0].error).toContain("重新获取配置");
      await owner.retry();
      expect(methods()).toEqual(["GET", "POST", "GET", "GET"]);
      expect(update).toHaveBeenLastCalledWith({ config: changed, error: "" });
    },
  );

  it("revalidates the seat and the session after confirmation", async () => {
    const { owner, fetcher, current, methods } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json(original))
      .mockResolvedValueOnce(Response.json(changed));
    await owner.retry();
    const cancelled = owner.rotate();
    current.mockReturnValue(false);
    await cancelled;
    expect(methods()).toEqual(["GET"]);
    current.mockReturnValue(true);
    const confirmed = owner.rotate();
    useSession.getState().setAdminCsrf("fresh");
    await confirmed;
    expect(methods()).toEqual(["GET", "POST"]);
    expect(
      new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("x-csrf-token"),
    ).toBe("fresh");
  });

  it("aborts in-flight requests and ignores late results after switching rooms", async () => {
    const { owner, fetcher, update } = setup();
    fetcher.mockResolvedValueOnce(Response.json(original));
    const read = owner.retry();
    owner.dispose();
    await read;
    await owner.retry();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith({ config: null, error: "" });
  });

  it("does not reconcile against a new room after an old rotation is cancelled", async () => {
    const { owner, fetcher, update, methods } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json(original))
      .mockImplementationOnce(stall);
    await owner.retry();
    const rotating = owner.rotate();
    await vi.advanceTimersByTimeAsync(0);
    owner.dispose();
    await rotating;
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(methods()).toEqual(["GET", "POST"]);
    expect(update).toHaveBeenLastCalledWith({ config: null, error: "" });
  });

  it("never posts after cancellation or repeats a rejected reset", async () => {
    const { owner, fetcher, update, methods } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json(original))
      .mockResolvedValueOnce(
        Response.json({ error: { message: "权限已变更" } }, { status: 403 }),
      );
    await owner.retry();
    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    await owner.rotate();
    expect(methods()).toEqual(["GET"]);
    expect(update).toHaveBeenLastCalledWith({ config: original, error: "" });
    await owner.rotate();
    await owner.rotate();
    expect(methods()).toEqual(["GET", "POST"]);
    expect(update).toHaveBeenLastCalledWith({
      config: null,
      error: "权限已变更",
    });
  });
});
