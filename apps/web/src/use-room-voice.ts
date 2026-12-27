import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { AudioPreferenceEdit, AudioPreferences } from "./preferences.js";
import {
  getMicrophoneGain,
  loadPreferences,
  savePreferences,
  recheckMicrophoneOnEntry,
  setMicrophoneOnEntry,
  subscribeAudioPreferenceResets,
  subscribeAudioPreferences,
  voiceMixSettings,
} from "./preferences.js";
import { SESSION_RELEASE_EVENT } from "./session-lifecycle.js";
import { useSession } from "./store.js";
import {
  requestSeatCredential,
  type VoiceBootstrap,
} from "./voice-credentials.js";
import type { VoiceSession } from "./voice/session.js";
import { RoomEntryCues } from "./voice/sound-cues.js";
import { noiseLevelFor } from "./voice/policy.js";
import { canStartGlobalPushToTalk } from "./voice/push-to-talk-key.js";
import {
  trackVoiceOwnerRelease,
  waitForVoiceOwnerRelease,
} from "./voice-owner-lifecycle.js";
import {
  initialVoiceState,
  type VoiceDiagnostics,
  type VoiceMember,
} from "./voice/types.js";

interface RoomVoiceOptions {
  accountId: string | null;
  roomId: string;
  memberId: string | null;
  enabled: boolean;
  away: boolean;
  members: readonly VoiceMember[];
  preferences: AudioPreferences;
  transientVolumes: Readonly<Record<string, number>>;
  onBootstrap(value: VoiceBootstrap): void;
}

export async function microphoneAlreadyAllowed(): Promise<boolean> {
  try {
    if (navigator.permissions?.query) {
      const result = await navigator.permissions.query({
        name: "microphone" as PermissionName,
      });
      return result.state === "granted";
    }
  } catch {
    // Some WebKit versions do not expose a microphone permission descriptor.
  }
  return false;
}

export function useRoomVoice(options: RoomVoiceOptions) {
  const latest = useRef(options);
  latest.current = options;
  const session = useRef<VoiceSession | null>(null);
  const [entryCues] = useState(() => new RoomEntryCues());
  const teardown = useRef<Promise<void>>(Promise.resolve());
  const [state, setState] = useState(initialVoiceState);
  const [diagnostics, setDiagnostics] = useState<VoiceDiagnostics | null>(null);
  const [retry, setRetry] = useState(0);
  const [released, setReleased] = useState(false);
  const [anyoneSpeaking, setAnyoneSpeaking] = useState(false);
  const [restoreBlocked, setRestoreBlocked] = useState(false);
  const command = useRef(0);
  const cancelRestore = useRef<(() => void) | null>(null);
  const appliedPtt = useRef(options.preferences.pushToTalk);

  const settings = () =>
    voiceMixSettings(
      latest.current.preferences,
      latest.current.transientVolumes,
      state.activeInputDeviceId,
    );
  // Validation rebuilds both level maps on every preference write. Compare
  // the effective voice values, not object identities or program controls.
  const mixKey = useMemo(
    () => JSON.stringify(settings()),
    [options.preferences, options.transientVolumes, state.activeInputDeviceId],
  );

  useEffect(() => {
    setReleased(false);
  }, [options.accountId, options.roomId]);

  useEffect(() => {
    const release = () => {
      ++command.current;
      setReleased(true);
      void session.current?.disconnect();
    };
    // BFCache can return to a room whose previous session is no longer valid.
    // Re-bootstrap membership before considering capture; don't reuse its JWT.
    const shown = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    window.addEventListener(SESSION_RELEASE_EVENT, release);
    window.addEventListener("pageshow", shown);
    return () => {
      window.removeEventListener(SESSION_RELEASE_EVENT, release);
      window.removeEventListener("pageshow", shown);
    };
  }, []);

  useEffect(() => {
    const { accountId, roomId, memberId, enabled } = latest.current;
    // A lost seat or a released session has no new owner to update the UI.
    setState(initialVoiceState);
    setDiagnostics(null);
    setAnyoneSpeaking(false);
    setRestoreBlocked(false);
    if (!enabled || !accountId || !memberId || released) return;
    let active = true;
    let owner: VoiceSession | null = null;
    const intent = ++command.current;
    const restore = recheckMicrophoneOnEntry(accountId);
    appliedPtt.current = latest.current.preferences.pushToTalk;
    const current = () =>
      active &&
      owner !== null &&
      session.current === owner &&
      latest.current.enabled &&
      latest.current.accountId === accountId &&
      latest.current.memberId === memberId &&
      latest.current.roomId === roomId &&
      useSession.getState().account?.id === accountId &&
      useSession.getState().memberId === memberId;
    const maybeRestore = async () => {
      const canRestore = () =>
        restore &&
        !latest.current.away &&
        intent === command.current &&
        current() &&
        recheckMicrophoneOnEntry(accountId) &&
        owner?.getState().connection === "connected" &&
        owner.getState().microphone === "off";
      if (!canRestore()) return;
      if (document.visibilityState !== "visible") {
        document.addEventListener("visibilitychange", whenVisible);
        return;
      }
      // This must never trigger a fresh permission prompt on its own.
      const allowed = await microphoneAlreadyAllowed();
      if (!canRestore()) return;
      if (!allowed || document.visibilityState !== "visible") {
        setRestoreBlocked(true);
        return;
      }
      ++command.current;
      // This guard belongs only to a pending automatic request. As soon as
      // the publication is live, blur/visibility must leave it untouched.
      const target = owner;
      if (!target) return;
      const finish = () => {
        if (cancelRestore.current !== cancel) return;
        cancelRestore.current = null;
        document.removeEventListener("visibilitychange", check);
        unsubscribe();
      };
      const cancel = () => {
        if (cancelRestore.current !== cancel) return;
        finish();
        if (target.getState().microphone !== "requesting") return;
        ++command.current;
        void target.closeMicrophone();
        if (current()) setRestoreBlocked(true);
      };
      const check = () => {
        if (
          !current() ||
          document.visibilityState !== "visible" ||
          !recheckMicrophoneOnEntry(accountId)
        )
          cancel();
      };
      const unsubscribe = subscribeAudioPreferences(check);
      cancelRestore.current = cancel;
      document.addEventListener("visibilitychange", check);
      try {
        await target.openMicrophone(loadPreferences(accountId).pushToTalk);
      } finally {
        finish();
      }
    };
    function whenVisible() {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", whenVisible);
      void maybeRestore();
    }
    // A previous owner may still be releasing its Web Lock. Never race ourselves.
    void Promise.all([teardown.current, waitForVoiceOwnerRelease(accountId)])
      .then(() => import("./voice/session.js"))
      .then(({ VoiceSession: Session }) => {
        if (!active) return;
        owner = new Session({
          accountId,
          roomId,
          entryCues,
          cuesEnabled: () => latest.current.preferences.soundCues !== false,
          members: [...latest.current.members],
          settings: settings(),
          resolveMicrophoneGain: (deviceId) =>
            getMicrophoneGain(latest.current.preferences, deviceId),
          getCredentials: (signal) =>
            requestSeatCredential(
              { accountId, roomId, memberId },
              signal,
              () => {
                const value = latest.current;
                const auth = useSession.getState();
                return active &&
                  value.enabled &&
                  value.accountId &&
                  value.memberId &&
                  auth.account?.id === accountId
                  ? {
                      accountId: value.accountId,
                      roomId: value.roomId,
                      memberId: value.memberId,
                      csrf: auth.roomCsrf,
                    }
                  : null;
              },
              (bootstrap) => latest.current.onBootstrap(bootstrap),
            ),
          onState: (next) => {
            if (active) setState(next);
          },
          onSpeakers: (members) => {
            if (active) setAnyoneSpeaking(members.length > 0);
          },
        });
        session.current = owner;
        return owner.connect().then(maybeRestore);
      })
      .catch((error: unknown) => {
        if (active)
          setState({
            ...initialVoiceState,
            connection: "error",
            error: error instanceof Error ? error.message : "语音模块加载失败",
          });
      });
    return () => {
      active = false;
      cancelRestore.current?.();
      ++command.current;
      document.removeEventListener("visibilitychange", whenVisible);
      if (session.current === owner) session.current = null;
      if (owner)
        teardown.current = trackVoiceOwnerRelease(
          accountId,
          owner.disconnect(),
        );
    };
  }, [
    options.accountId,
    options.roomId,
    options.memberId,
    options.enabled,
    released,
    retry,
  ]);

  useEffect(() => {
    session.current?.updateSettings(settings());
  }, [mixKey, state.activeInputDeviceId]);
  useEffect(() => {
    if (options.enabled && options.memberId && !released)
      entryCues.observe(
        options.roomId,
        options.memberId,
        options.members,
        options.preferences.soundCues !== false &&
          options.preferences.callVolume > 0,
      );
    session.current?.updateMembers([...options.members]);
  }, [
    entryCues,
    options.enabled,
    options.memberId,
    options.members,
    options.preferences.callVolume,
    options.preferences.soundCues,
    options.roomId,
    released,
  ]);
  useEffect(() => {
    if (appliedPtt.current === options.preferences.pushToTalk) return;
    appliedPtt.current = options.preferences.pushToTalk;
    ++command.current;
    setRestoreBlocked(false);
    void session.current?.closeMicrophone();
  }, [options.preferences.pushToTalk]);
  useEffect(
    () =>
      subscribeAudioPreferenceResets(() => {
        ++command.current;
        setRestoreBlocked(false);
        void session.current?.closeMicrophone();
      }),
    [],
  );
  useLayoutEffect(() => {
    if (options.away) {
      cancelRestore.current?.();
      session.current?.setPushToTalkPressed(false);
      return;
    }
    if (!options.preferences.pushToTalk) return;
    const keyDown = (event: KeyboardEvent) => {
      // Release remains unconditional in VoiceSession, even if focus moved.
      if (!canStartGlobalPushToTalk(event)) return;
      const microphone = session.current?.getState().microphone;
      if (microphone !== "armed" && microphone !== "transmitting") return;
      event.preventDefault();
      session.current?.setPushToTalkPressed(true);
    };
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [options.preferences.pushToTalk, options.away]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible")
        setDiagnostics(session.current?.getDiagnostics() ?? null);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Honor the rendered action, not a later track state. In particular a
  // delayed click on "close" must never open a new microphone.
  function closeMicrophone() {
    cancelRestore.current?.();
    ++command.current;
    setRestoreBlocked(false);
    void session.current?.closeMicrophone(true);
    const accountId = latest.current.accountId;
    if (accountId && useSession.getState().account?.id === accountId)
      setMicrophoneOnEntry(accountId, false);
  }
  function toggleMicrophone() {
    if (state.microphone !== "off" && state.microphone !== "error") {
      closeMicrophone();
      return;
    }
    const owner = session.current;
    const accountId = latest.current.accountId;
    if (
      !owner ||
      !accountId ||
      !latest.current.enabled ||
      useSession.getState().account?.id !== accountId
    )
      return;
    const mic = owner.getState().microphone;
    if (latest.current.away || (mic !== "off" && mic !== "error")) return;
    cancelRestore.current?.();
    const id = ++command.current;
    setRestoreBlocked(false);
    const preferences = loadPreferences(accountId);
    openAndRemember(owner, id, accountId, preferences.pushToTalk);
  }

  function openAndRemember(
    owner: VoiceSession,
    id: number,
    accountId: string,
    ptt: boolean,
  ) {
    void owner.openMicrophone(ptt, true).then(() => {
      if (
        id !== command.current ||
        session.current !== owner ||
        latest.current.accountId !== accountId ||
        !latest.current.enabled ||
        useSession.getState().account?.id !== accountId
      )
        return;
      const next = owner.getState().microphone;
      if (next === "armed" || next === "transmitting")
        setMicrophoneOnEntry(accountId, true);
    });
  }

  // This callback is only called by this room's own mixer. Storage events from
  // other tabs may change settings but cannot open the microphone.
  function changePreferences(edit: AudioPreferenceEdit) {
    const accountId = latest.current.accountId;
    if (!accountId || useSession.getState().account?.id !== accountId) return;
    const before = loadPreferences(accountId);
    const next = edit(before);
    const owner = session.current;
    const changedSource =
      before.inputDeviceId !== next.inputDeviceId ||
      before.mode !== next.mode ||
      (noiseLevelFor(before) === 0) !== (noiseLevelFor(next) === 0);
    const changedPTT = before.pushToTalk !== next.pushToTalk;
    // Unidentified inputs have no persistent gain. Never promote a muted
    // track to an unidentified or different device at unity on a recapture.
    const stopInstead = changedSource && owner?.isInputSilenced();
    if (changedPTT) {
      // Arming a key is not permission to switch to an always-live mic.
      ++command.current;
      setRestoreBlocked(false);
      void owner?.closeMicrophone();
    }
    if (changedSource || changedPTT) cancelRestore.current?.();
    const intent = owner?.getState();
    savePreferences(edit, accountId);
    const saved = loadPreferences(accountId);
    if (stopInstead) {
      ++command.current;
      setMicrophoneOnEntry(accountId, false);
      void owner?.closeMicrophone();
      return;
    }
    if (
      owner &&
      changedSource &&
      !changedPTT &&
      saved.inputDeviceId === next.inputDeviceId &&
      saved.mode === next.mode &&
      saved.pushToTalk === next.pushToTalk &&
      noiseLevelFor(saved) === noiseLevelFor(next) &&
      (!intent?.activeInputDeviceId ||
        getMicrophoneGain(saved, intent.activeInputDeviceId) > 0) &&
      intent?.connection === "connected" &&
      (intent.microphone === "armed" ||
        intent.microphone === "transmitting" ||
        intent.microphone === "requesting") &&
      session.current === owner &&
      latest.current.enabled
    ) {
      ++command.current;
      owner.updateSettings(
        voiceMixSettings(
          saved,
          latest.current.transientVolumes,
          intent.activeInputDeviceId,
        ),
      );
      if (intent.microphone === "requesting")
        openAndRemember(owner, command.current, accountId, saved.pushToTalk);
      else void owner.openMicrophone(saved.pushToTalk);
    }
  }

  return {
    state,
    diagnostics,
    anyoneSpeaking,
    restoreBlocked,
    changePreferences,
    changeEntry: (enabled: boolean) => {
      const accountId = latest.current.accountId;
      if (!accountId || useSession.getState().account?.id !== accountId) return;
      if (!enabled) cancelRestore.current?.();
      ++command.current;
      setRestoreBlocked(false);
      setMicrophoneOnEntry(accountId, enabled);
    },
    retryOutputDevice: () => {
      void session.current?.retryOutputDevice();
    },
    enableAudio: () => {
      void session.current?.enableAudio();
    },
    toggleMicrophone,
    changeTemporaryGain: (value: number) => {
      const accountId = latest.current.accountId;
      const owner = session.current;
      if (
        !owner ||
        !accountId ||
        useSession.getState().account?.id !== accountId
      )
        return;
      if (owner.setTemporaryGain(value) && owner.isInputSilenced()) {
        ++command.current;
        setMicrophoneOnEntry(accountId, false);
      }
    },
    closeMicrophone,
    pressToTalk: (pressed: boolean, regularRelease = false) => {
      void session.current?.setPushToTalkPressed(pressed, regularRelease);
    },
    retry: () => {
      setReleased(false);
      setRetry((value) => value + 1);
    },
    takeOverTab: () => {
      void session.current?.takeOverTab();
    },
    disconnect: async () => {
      ++command.current;
      setReleased(true);
      const stopped = session.current?.disconnect();
      setState(initialVoiceState);
      setAnyoneSpeaking(false);
      await stopped;
    },
  };
}
