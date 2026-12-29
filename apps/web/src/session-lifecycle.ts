import type { QueryClient } from "@tanstack/react-query";

import { api, ApiError } from "./api.js";
import { purgeNonAudioStorage } from "./preferences.js";
import {
  confirmSessionLogout,
  markSessionChange,
  readSessionMarker,
  useSession,
} from "./store.js";
import {
  currentSessionGeneration,
  invalidateSessionOperations,
} from "./session-generation.js";

export const SESSION_RELEASE_EVENT = "simplewatch:session-release";
export const SESSION_CHANNEL = "simplewatch:session-lifecycle.v1";

/** Stop local capture immediately, even if the server logout request fails. */
export function releaseSessionMedia(): void {
  window.dispatchEvent(new Event(SESSION_RELEASE_EVENT));
  for (const element of document.querySelectorAll("video, audio")) {
    const media = element as HTMLMediaElement;
    media.pause();
    media.srcObject = null;
    media.removeAttribute("src");
    media.load();
  }
}

export function clearLocalSession(queryClient: QueryClient): void {
  invalidateSessionOperations();
  releaseSessionMedia();
  void queryClient.cancelQueries().catch(() => undefined);
  queryClient.clear();
  useSession.getState().clear(true);
  purgeNonAudioStorage();
}

// Notify other documents before waiting for the server: they may still
// have a live microphone or an in-flight session restore. Storage events
// and BroadcastChannel deliver the same signal; consume it only once.
let observedMarker = readSessionMarker();
function announce(kind: "in" | "out") {
  const marker = markSessionChange(kind);
  observedMarker = marker;
  try {
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.postMessage({ type: "logout", version: 1, marker });
    channel.close();
  } catch {
    // Storage events work independently of BroadcastChannel.
  }
  return marker;
}

export function newLogin() {
  announce("in");
}

export function receiveSessionChange(marker: string, client: QueryClient) {
  if (marker === observedMarker || !/^(in|out):[a-f0-9-]{36}$/.test(marker))
    return;
  const latest = readSessionMarker();
  if (latest && latest !== marker) return;
  observedMarker = marker;
  clearLocalSession(client);
}

let pendingLogout: Promise<void> | null = null;
let retry: {
  id: string;
  csrf: string;
  generation: number;
  marker: string;
} | null = null;

export function retryLogout() {
  if (
    !retry ||
    !useSession.getState().signedOut ||
    retry.generation !== currentSessionGeneration()
  )
    return;
  const { id, csrf, generation, marker } = retry;
  useSession.setState({ logoutUnconfirmed: false });
  void sendLogout(id, csrf, generation, marker);
}

export function logoutInFlight() {
  return pendingLogout;
}

/** Drop the authenticated surface synchronously. Only the request closure
 * retains the old anti-CSRF value, never a mounted screen. */
export function logoutAccount(queryClient: QueryClient): Promise<void> {
  if (pendingLogout) return pendingLogout;
  const { account, adminCsrf } = useSession.getState();
  clearLocalSession(queryClient);
  const marker = announce("out");
  return sendLogout(account?.id, adminCsrf, currentSessionGeneration(), marker);
}

function sendLogout(
  id: string | undefined,
  csrf: string | null,
  generation: number,
  marker: string,
) {
  retry = null;
  const work = performLogout(id, csrf, generation, marker);
  pendingLogout = work;
  void work.then(
    () => {
      if (pendingLogout === work) pendingLogout = null;
    },
    () => {
      if (pendingLogout === work) pendingLogout = null;
      if (
        generation === currentSessionGeneration() &&
        useSession.getState().signedOut
      ) {
        if (id && csrf) retry = { id, csrf, generation, marker };
        useSession.setState({ logoutUnconfirmed: true });
      }
    },
  );
  return work;
}

async function performLogout(
  accountId: string | undefined,
  csrf: string | null,
  generation: number,
  marker: string,
): Promise<void> {
  if (!accountId || !csrf)
    throw new ApiError(
      401,
      "SESSION_UNAVAILABLE",
      "尚未确认登录状态，请刷新后重试退出",
    );

  const assertCurrent = () => {
    const current = useSession.getState().account;
    if (current || generation !== currentSessionGeneration())
      throw new ApiError(
        401,
        "SESSION_CHANGED",
        "账户已变化，请刷新确认当前登录状态",
      );
  };

  const finish = () => {
    assertCurrent();
    confirmSessionLogout(marker);
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      assertCurrent();
      await api<void>("/api/v1/auth/logout", {
        method: "POST",
        headers: { "x-csrf-token": csrf },
        body: "{}",
        keepalive: true,
        signal: AbortSignal.timeout(3000),
      });
      finish();
      return;
    } catch (error) {
      // In particular, a new login of the SAME account is a different session.
      // Never recover its CSRF token and use it to retry an older logout.
      assertCurrent();
      // A previous response can have been lost after server-side revocation.
      // Only this explicit server auth rejection proves the session is no longer valid.
      if (
        error instanceof ApiError &&
        error.status === 401 &&
        error.code === "UNAUTHORIZED"
      ) {
        finish();
        return;
      }
      // The server may have revoked the cookie before its response was
      // interrupted. Retry once with the original CSRF, not a new login's.
      if (
        attempt === 0 &&
        (!(error instanceof ApiError) || error.status >= 500) &&
        globalThis.navigator?.onLine !== false
      )
        continue;
      // The server already accepts rotated tokens for this login only.
      // Session resume could admit a viewer or select a different login.
      throw error;
    }
  }
}
