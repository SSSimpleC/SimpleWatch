import { useEffect, useRef, useState } from "react";

import { confirmAction } from "../../components/ConfirmAction.js";
import { currentSessionGeneration } from "../../session-generation.js";
import { useSession } from "../../store.js";

/**
 * Opening a non-blocking confirmation is not a lease on the current account.
 * Ignore responses after navigating, logging out, or replacing the session;
 * keep the same guard until the actual mutation settles.
 */
export function useHostConfirmation(scope: string) {
  const lifetime = useRef(0);
  const busy = useRef(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    busy.current = false;
    setConfirming(false);
    return () => {
      lifetime.current += 1;
    };
  }, [scope]);

  async function confirmHostAction(
    options: Parameters<typeof confirmAction>[0],
    apply: (current: () => boolean) => Promise<void>,
  ) {
    if (busy.current) return;
    const session = useSession.getState();
    if (session.account?.role !== "host" || !session.adminCsrf) return;
    const generation = currentSessionGeneration();
    const route = lifetime.current;
    const current = () => {
      const latest = useSession.getState();
      return (
        lifetime.current === route &&
        currentSessionGeneration() === generation &&
        latest.account?.role === "host" &&
        latest.account.id === session.account?.id &&
        latest.adminCsrf === session.adminCsrf
      );
    };
    busy.current = true;
    setConfirming(true);
    try {
      if (await confirmAction(options)) {
        if (current()) await apply(current);
      }
    } finally {
      if (lifetime.current === route) {
        busy.current = false;
        setConfirming(false);
      }
    }
  }
  return { confirming, confirmHostAction };
}
