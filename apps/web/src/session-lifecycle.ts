import type { QueryClient } from "@tanstack/react-query";

import { api, ApiError, type AccountSession } from "./api.js";
import { purgeNonAudioStorage } from "./preferences.js";
import { useSession } from "./store.js";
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

let pendingLogout: Promise<void> | null = null;
let retry: { id: string; csrf: string; generation: number } | null = null;

export function retryLogout() {
  if (
    !retry ||
    !useSession.getState().signedOut ||
    retry.generation !== currentSessionGeneration()
  )
    return;
  const { id, csrf, generation } = retry;
  useSession.setState({ logoutUnconfirmed: false });
  void sendLogout(id, csrf, generation);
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
  return sendLogout(account?.id, adminCsrf, currentSessionGeneration());
}

function sendLogout(
  id: string | undefined,
  csrf: string | null,
  generation: number,
) {
  retry = null;
  const work = performLogout(id, csrf, generation);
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
        if (id && csrf) retry = { id, csrf, generation };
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
    try {
      if (typeof BroadcastChannel === "undefined") return;
      const channel = new BroadcastChannel(SESSION_CHANNEL);
      channel.postMessage({ type: "logout", version: 1 });
      channel.close();
    } catch {
      // Cross-tab messaging is optional; the server already revoked this session.
    }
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
      if (!(error instanceof ApiError) || error.status >= 500) {
        if (attempt === 0 && globalThis.navigator?.onLine !== false) continue;
        throw error;
      }
      if (error.code !== "CSRF_INVALID" || attempt > 0) throw error;
      let session: AccountSession;
      try {
        assertCurrent();
        session = await api<AccountSession>("/api/v1/auth/session", {
          signal: AbortSignal.timeout(3000),
        });
      } catch (recoveryError) {
        assertCurrent();
        if (
          recoveryError instanceof ApiError &&
          recoveryError.status === 401 &&
          recoveryError.code === "UNAUTHORIZED"
        ) {
          finish();
          return;
        }
        throw recoveryError;
      }
      assertCurrent();
      if (session.account.id !== accountId)
        throw new ApiError(
          401,
          "SESSION_CHANGED",
          "账户已变化，请刷新后再退出",
        );
      csrf = session.csrfToken;
    }
  }
}
