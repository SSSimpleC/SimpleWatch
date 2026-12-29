import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { sessionMarkerKey, readSessionMarker } from "./store.js";
import {
  clearLocalSession,
  receiveSessionChange,
  SESSION_CHANNEL,
} from "./session-lifecycle.js";

export function SessionLifecycleBoundary() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const receive = (event: StorageEvent) => {
      if (event.key === sessionMarkerKey && event.newValue)
        receiveSessionChange(event.newValue, queryClient);
    };
    const recheck = () => {
      const marker = readSessionMarker();
      if (marker) receiveSessionChange(marker, queryClient);
    };
    window.addEventListener("storage", receive);
    window.addEventListener("pageshow", recheck);
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(SESSION_CHANNEL);
    } catch {
      // Some browsers provide localStorage but not BroadcastChannel.
    }
    if (channel)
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
        if ("marker" in value && typeof value.marker === "string")
          receiveSessionChange(value.marker, queryClient);
        else clearLocalSession(queryClient);
      };
    return () => {
      channel?.close();
      window.removeEventListener("storage", receive);
      window.removeEventListener("pageshow", recheck);
    };
  }, [queryClient]);
  return null;
}
