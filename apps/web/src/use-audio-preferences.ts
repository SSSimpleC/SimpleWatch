import { useCallback, useSyncExternalStore } from "react";

import {
  clearAudioPreferences,
  loadPreferences,
  savePreferences,
  subscribeAudioPreferences,
  type AudioPreferenceEdit,
} from "./preferences.js";

/** Account switches never render the previous account's cached preferences. */
export function useAudioPreferences(accountId: string | null | undefined) {
  const getSnapshot = useCallback(
    () => loadPreferences(accountId),
    [accountId],
  );
  const preferences = useSyncExternalStore(
    subscribeAudioPreferences,
    getSnapshot,
    () => loadPreferences(null),
  );
  const setPreferences = useCallback(
    (update: AudioPreferenceEdit) => {
      if (!accountId) return;
      savePreferences(update, accountId);
    },
    [accountId],
  );
  return { preferences, setPreferences, clearAudioPreferences };
}
