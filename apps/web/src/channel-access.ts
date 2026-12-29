import { api, ApiError, type AccountSession } from "./api.js";
import type { VoiceCredentials, VoiceMember } from "./voice/types.js";

export type ChannelGrant = VoiceCredentials & {
  accountId: string;
  identity: string;
  listenOnlyOnEntry?: boolean;
  members: VoiceMember[];
};
type Session = Pick<AccountSession, "account" | "csrfToken">;
type Context = { accountId: string; csrf: string | null };

export const channelSessionPath = "/api/v1/voice/session";

// Keep only the tab's intent and a public participant identifier. Never
// persist the RTC token, the CSRF proof, or the names of other participants.
const key = (id: string) => "simplewatch.channel.v3:" + id;
export function channelIntent(accountId: string | null) {
  if (!accountId) return null;
  try {
    const value = sessionStorage.getItem(key(accountId));
    return value === "left" || value?.startsWith("v3:" + accountId + ":")
      ? value
      : null;
  } catch {
    return null;
  }
}
export function setChannelIntent(accountId: string, value: string | null) {
  try {
    if (value) sessionStorage.setItem(key(accountId), value);
    else sessionStorage.removeItem(key(accountId));
  } catch {
    // In memory ownership remains authoritative when storage is blocked.
  }
}

export type ChannelCommand =
  | { action: "credentials"; previousIdentity?: string }
  | { action: "leave"; identity: string }
  | { action: "remove"; accountId: string; identity: string };

// No room bootstrap, automatic seating or rotation of the playback CSRF.
// Retry only a definite CSRF rejection, never an uncertain grant.
export async function requestChannel<C extends ChannelCommand>(
  accountId: string,
  command: C,
  current: () => Context | null,
  signal?: AbortSignal,
): Promise<C extends { action: "credentials" } ? ChannelGrant : void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, 10_000);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const live = () => {
    controller.signal.throwIfAborted();
    const context = current();
    if (!context || context.accountId !== accountId)
      throw new DOMException("语音会话已变化", "AbortError");
    return context;
  };
  const refresh = async () => {
    live();
    const session = await api<Session>(channelSessionPath, {
      signal: controller.signal,
      cache: "no-store",
    });
    live();
    if (session?.account?.id !== accountId || !session.csrfToken)
      throw new ApiError(401, "SESSION_CHANGED", "账户已变化，请重新登录");
    return session.csrfToken;
  };
  try {
    let csrf = live().csrf;
    let recovered = false;
    if (!csrf) {
      csrf = await refresh();
      recovered = true;
    }
    const { action, ...body } = command;
    for (;;) {
      live();
      try {
        const result = await api<
          C extends { action: "credentials" } ? ChannelGrant : void
        >("/api/v1/voice/" + action, {
          method: "POST",
          headers: { "x-csrf-token": csrf },
          body: JSON.stringify(
            action === "remove" ? body : { accountId, ...body },
          ),
          signal: controller.signal,
          keepalive: action === "leave",
        });
        live();
        if (
          action === "credentials" &&
          (!result ||
            result.accountId !== accountId ||
            !result.identity.startsWith("v3:" + accountId + ":") ||
            !result.members.some(
              (m) => m.id === accountId && m.accountId === accountId,
            ))
        )
          throw new ApiError(401, "SESSION_CHANGED", "语音身份已失效");
        return result;
      } catch (error) {
        if (
          recovered ||
          !(error instanceof ApiError) ||
          error.status !== 401 ||
          error.code !== "CSRF_INVALID"
        )
          throw error;
        recovered = true;
        csrf = await refresh();
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timeout);
  }
}
