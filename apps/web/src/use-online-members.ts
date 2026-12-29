import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, readWithDeadline } from "./api.js";
import { channelSessionPath } from "./channel-access.js";
import { currentSessionGeneration } from "./session-generation.js";
import { clearLocalSession } from "./session-lifecycle.js";
import { useSession } from "./store.js";

export type OnlineMember = { accountId: string; nickname: string };
const empty: readonly OnlineMember[] = [];

// Only a live authenticated document is online. Never use the voice token's
// account directory, the number of seats or a cookie's age as presence.
export function readPresence(data: string, self: string) {
  const body: unknown = JSON.parse(data);
  if (
    !body ||
    typeof body !== "object" ||
    !("members" in body) ||
    !Array.isArray(body.members)
  )
    return null;
  const members = new Map<string, OnlineMember>();
  for (const value of body.members as unknown[]) {
    if (
      !value ||
      typeof value !== "object" ||
      !("accountId" in value) ||
      !("nickname" in value) ||
      typeof value.accountId !== "string" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value.accountId) ||
      typeof value.nickname !== "string" ||
      !value.nickname.trim() ||
      value.nickname.length > 64
    )
      return null;
    members.set(value.accountId, {
      accountId: value.accountId,
      nickname: value.nickname,
    });
  }
  return members.has(self) ? [...members.values()] : null;
}

export function useOnlineMembers(accountId: string | null) {
  const client = useQueryClient();
  const [snapshot, setSnapshot] = useState<{
    owner: string;
    members: readonly OnlineMember[];
  } | null>(null);
  useEffect(() => {
    setSnapshot(null);
    if (!accountId || typeof EventSource === "undefined") return;
    const generation = currentSessionGeneration();
    let stopped = false;
    let feed: EventSource | undefined;
    let timer: number | undefined;
    let backoff = 2500;
    const controller = new AbortController();
    const current = () =>
      !stopped &&
      generation === currentSessionGeneration() &&
      useSession.getState().account?.id === accountId;
    const retry = () => {
      if (!current()) return;
      timer = window.setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
    async function confirmSession() {
      try {
        const result = await readWithDeadline<{ account: { id: string } }>(
          channelSessionPath,
          5000,
          controller.signal,
        );
        if (!current()) return;
        if (result?.account?.id && result.account.id !== accountId) {
          clearLocalSession(client);
          return;
        }
      } catch (error) {
        if (
          current() &&
          error instanceof ApiError &&
          error.status === 401 &&
          error.code === "UNAUTHORIZED"
        ) {
          clearLocalSession(client);
          return;
        }
      }
      retry();
    }
    function connect() {
      if (!current() || !accountId) return;
      const self = accountId;
      let stream: EventSource;
      try {
        stream = new EventSource("/api/v1/presence/events", {
          withCredentials: true,
        });
      } catch {
        retry();
        return;
      }
      feed = stream;
      const valid = () => current() && stream === feed;
      const expired = () => {
        if (!valid()) return;
        feed = undefined;
        stream.close();
        setSnapshot(null);
        void confirmSession();
      };
      stream.addEventListener("presence", (event) => {
        if (!valid()) return;
        try {
          const members = readPresence(
            (event as MessageEvent<string>).data,
            self,
          );
          if (!members) return;
          backoff = 2500;
          setSnapshot({ owner: self, members });
        } catch {
          /* Ignore partial data without touching playback or RTC. */
        }
      });
      stream.addEventListener("session-expired", expired);
      stream.onerror = () => {
        if (!valid()) return;
        setSnapshot(null);
        if (stream.readyState === EventSource.CLOSED) expired();
      };
    }
    connect();
    function stop() {
      stopped = true;
      feed?.close();
      controller.abort();
      window.clearTimeout(timer);
    }
    window.addEventListener("pagehide", stop);
    return () => {
      stop();
      window.removeEventListener("pagehide", stop);
    };
  }, [accountId, client]);
  return snapshot?.owner === accountId ? snapshot.members : empty;
}
