import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { clearLocalSession, SESSION_CHANNEL } from "./session-lifecycle.js";

export function SessionLifecycleBoundary() {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(SESSION_CHANNEL);
    } catch {
      return;
    }
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const value = event.data;
      if (
        !value ||
        typeof value !== "object" ||
        !("type" in value) ||
        value.type !== "logout" ||
        !("version" in value) ||
        value.version !== 1
      )
        return;
      clearLocalSession(queryClient);
    };
    return () => channel.close();
  }, [queryClient]);
  return null;
}
