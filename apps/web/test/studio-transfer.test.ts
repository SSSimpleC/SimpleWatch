import { QueryClient } from "@tanstack/react-query";
import type { MouseEvent } from "react";
import { Upload, type HttpRequest, type HttpResponse } from "tus-js-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminQueryKeys } from "../src/admin-data.js";
import {
  dismissStudioTransfer,
  getStudioTask,
  getStudioTransferProgress,
  setStudioTransferSurface,
  studioDepartureLink,
} from "../src/pages/admin/studio-transfer.js";
import {
  startStudioUpload,
  stopStudioUpload,
} from "../src/pages/admin/use-studio-upload.js";
import { invalidateSessionOperations } from "../src/session-generation.js";
import { SESSION_RELEASE_EVENT } from "../src/session-lifecycle.js";
import { useSession } from "../src/store.js";

const file = new File(["video"], "private.mp4");
const account = { id: "host", username: "Host", role: "host" } as const;
const patch = {
  getMethod: () => "PATCH",
  getHeader: (header: string) => (header === "Upload-Offset" ? "0" : undefined),
} as HttpRequest;

function setup() {
  vi.stubGlobal("window", new EventTarget());
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      Response.json({
        uploadId: "one",
        uploadToken: "fake",
        tusEndpoint: "https://example.invalid/upload",
      }),
    ),
  );
  vi.stubGlobal("fetch", fetcher);
  const queries = new QueryClient();
  const invalidate = vi.spyOn(queries, "invalidateQueries");
  const start = vi
    .spyOn(Upload.prototype, "start")
    .mockImplementation(() => {});
  const abort = vi
    .spyOn(Upload.prototype, "abort")
    .mockResolvedValue(undefined);
  useSession.getState().setAccount(account);
  useSession.getState().setAdminCsrf("csrf");
  setStudioTransferSurface(true);
  const upload = () => startStudioUpload(file, queries);
  return { fetcher, invalidate, start, abort, upload };
}

function warned() {
  const event = new Event("beforeunload", { cancelable: true });
  Object.defineProperty(event, "returnValue", { writable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  setStudioTransferSurface(false);
  useSession.getState().clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("studio upload navigation", () => {
  function click(pathname: string) {
    const origin = "https://example.invalid";
    vi.stubGlobal("window", { location: { origin } });
    const link = { origin, pathname, target: "", hasAttribute: () => false };
    class Icon {
      closest() {
        return link;
      }
    }
    vi.stubGlobal("Element", Icon);
    const event = {
      target: new Icon(),
      button: 0,
    } as unknown as MouseEvent<HTMLElement>;
    return { link, event };
  }

  it.each(["/settings", "/diagnostics", "/room/one"])(
    "preserves the original %s link only for a retained seat",
    (path) => {
      const { link, event } = click(path);
      expect(studioDepartureLink(event, "/room/one")).toBeNull();
      expect(studioDepartureLink(event, null)).toBe(link);
    },
  );

  it("intercepts the lobby or a different room, never the studio", () => {
    const { link, event } = click("/");
    expect(studioDepartureLink(event, "/room/one")).toBe(link);
    link.pathname = "/room/two";
    expect(studioDepartureLink(event, "/room/one")).toBe(link);
    link.pathname = "/admin";
    expect(studioDepartureLink(event, null)).toBeNull();
  });

  it("leaves modified clicks, new tabs, downloads and external links alone", () => {
    const { link, event } = click("/");
    for (const change of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { button: 1 },
      { defaultPrevented: true },
    ])
      expect(studioDepartureLink({ ...event, ...change }, null)).toBeNull();
    link.target = "_blank";
    expect(studioDepartureLink(event, null)).toBeNull();
    link.target = "";
    link.hasAttribute = () => true;
    expect(studioDepartureLink(event, null)).toBeNull();
    link.hasAttribute = () => false;
    link.origin = "https://elsewhere.invalid";
    expect(studioDepartureLink(event, null)).toBeNull();
  });
});

describe("document-owned studio transfer", () => {
  it("continues authorization and progress across trusted surfaces with no mounted subscriber", async () => {
    const { upload, invalidate, start, fetcher, abort } = setup();
    const pending = upload();
    expect(getStudioTransferProgress()?.state).toBe("authorizing");
    setStudioTransferSurface(true);
    expect(warned()).toBe(true);
    await pending;
    const callbacks = getStudioTask()!.client!.options;
    useSession.getState().setRoomCsrf("renewed");
    callbacks.onProgress!(2, file.size);
    const snapshot = getStudioTransferProgress();
    setStudioTransferSurface(true);
    dismissStudioTransfer();
    await upload();
    expect(getStudioTransferProgress()).toBe(snapshot);
    expect(snapshot).toMatchObject({ state: "uploading", uploaded: 2 });
    expect(start).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
    callbacks.onSuccess!({ lastResponse: {} as HttpResponse });
    expect(warned()).toBe(false);
    expect(getStudioTask()).toBeNull();
    expect(getStudioTransferProgress()?.state).toBe("processing");
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({
      queryKey: adminQueryKeys.media,
    });
    await stopStudioUpload();
    expect(fetcher).toHaveBeenCalledOnce();
    dismissStudioTransfer();
    expect(getStudioTransferProgress()).toBeNull();
  });

  it("drops late authorization and rejects new work on untrusted screens", async () => {
    const { upload, start, fetcher } = setup();
    const pending = upload();
    setStudioTransferSurface(false);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await pending;
    await upload();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(getStudioTransferProgress()).toBeNull();
  });

  it("redacts file details when the server rejects the login", async () => {
    const { upload, start, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      Response.json(
        { error: { code: "UNAUTHORIZED", message: file.name } },
        { status: 401 },
      ),
    );
    await upload();
    expect(start).not.toHaveBeenCalled();
    expect(getStudioTask()).toBeNull();
    expect(getStudioTransferProgress()?.state).toBe("failed");
    expect(JSON.stringify(getStudioTransferProgress())).not.toContain(
      file.name,
    );
  });

  it.each([
    ["page exit", () => window.dispatchEvent(new Event("pagehide"))],
    ["logout", () => window.dispatchEvent(new Event(SESSION_RELEASE_EVENT))],
    ["untrusted screen", () => setStudioTransferSurface(false)],
    ["loss of CSRF", () => useSession.getState().setAdminCsrf(null)],
    [
      "other account",
      () => useSession.getState().setAccount({ ...account, id: "other" }),
    ],
    [
      "loss of role",
      () => useSession.getState().setAccount({ ...account, role: "viewer" }),
    ],
    [
      "same account, new login",
      () => {
        invalidateSessionOperations();
        useSession.getState().setAdminCsrf("next");
      },
    ],
  ] as const)("drops private state on %s without DELETE", async (_, leave) => {
    const { upload, fetcher, invalidate, abort } = setup();
    await upload();
    const old = getStudioTask()!.client!.options;
    leave();
    expect(abort).toHaveBeenCalledExactlyOnceWith(false);
    expect(warned()).toBe(false);
    expect(getStudioTransferProgress()).toBeNull();
    useSession.getState().setAccount(account);
    useSession.getState().setAdminCsrf("new");
    setStudioTransferSurface(true);
    await upload();
    const replacement = getStudioTransferProgress();
    old.onProgress!(3, file.size);
    old.onError!(new Error("ignored"));
    old.onSuccess!({ lastResponse: {} as HttpResponse });
    expect(() => old.onBeforeRequest!(patch)).toThrow("Upload stopped");
    expect(getStudioTransferProgress()).toBe(replacement);
    expect(invalidate).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps explicit cancellation, but never deletes a possibly received final chunk", async () => {
    const { upload, fetcher, abort } = setup();
    await upload();
    await stopStudioUpload();
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "/api/v1/uploads/one",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(getStudioTransferProgress()?.state).toBe("cancelled");
    await upload();
    await getStudioTask()!.client!.options.onBeforeRequest!(patch);
    await stopStudioUpload();
    expect(abort).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(getStudioTransferProgress()?.message).toContain("可能已送达");
  });

  it("does not issue DELETE after a forced exit during explicit stop", async () => {
    const { upload, fetcher } = setup();
    await upload();
    const stopping = stopStudioUpload();
    expect(getStudioTransferProgress()?.state).toBe("cancelling");
    setStudioTransferSurface(false);
    await stopping;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(getStudioTransferProgress()).toBeNull();
  });

  it("removes failed notices on account changes and never echoes transport errors", async () => {
    const { upload } = setup();
    await upload();
    getStudioTask()!.client!.options.onError!(new Error("secret"));
    expect(getStudioTransferProgress()?.state).toBe("failed");
    expect(getStudioTransferProgress()?.message).not.toContain("secret");
    expect(warned()).toBe(false);
    useSession.getState().clear();
    expect(getStudioTransferProgress()).toBeNull();
  });
});
