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
import type { PushToTalkSource, VoiceSession } from "./voice/session.js";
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
  type VoiceSessionState,
} from "./voice/types.js";

interface RoomVoiceOptions {
  seatStamp?: string | null;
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

// Activity lights reflect actual senders. Local ducking follows only speech
// in this listener's mix, not SDK activity from a muted or unroutable peer.
export function audibleSpeech(
  active: readonly string[],
  options: Pick<
    RoomVoiceOptions,
    "accountId" | "members" | "preferences" | "transientVolumes"
  >,
  state: VoiceSessionState,
) {
  if (!active.length || state.connection !== "connected") return false;
  const prefs = options.preferences;
  const hearing =
    state.output === "running" &&
    prefs.callVolume > 0 &&
    (!state.sink || state.sink === "default" || state.sink === "selected");
  return active.some((id) => {
    const member = options.members.find((entry) => entry.id === id);
    if (!member) return false;
    if (options.accountId && member.accountId === options.accountId) {
      const gain = state.activeInputDeviceId
        ? getMicrophoneGain(prefs, state.activeInputDeviceId)
        : (state.temporaryMicGain ?? 100);
      return (
        state.microphone === "transmitting" &&
        !state.microphoneIssue &&
        gain > 0
      );
    }
    if (!hearing) return false;
    const key = member.accountId ?? `member:${member.id}`;
    return (
      (options.transientVolumes[key] ?? prefs.participantVolumes[key] ?? 100) >
      0
    );
  });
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

/** A retry is not a new room entry. Only a microphone that actually went
 * live (or armed) on this seat can be resumed, in the same PTT mode. */
export class SeatMicrophoneIntent {
  private seat = "";
  private liveMode: boolean | null = null;
  private manualCommand = -1;

  begin(accountId: string, roomId: string, memberId: string, ptt: boolean) {
    const seat = JSON.stringify([accountId, roomId, memberId]);
    const eligible = this.seat !== seat || this.liveMode === ptt;
    this.seat = seat;
    this.revoke();
    return eligible;
  }

  revoke() {
    this.liveMode = null;
    this.manualCommand = -1;
  }

  opened(ptt: boolean) {
    this.liveMode = ptt;
    this.manualCommand = -1;
  }

  rememberOnSuccess(command: number) {
    this.manualCommand = command;
  }

  shouldRemember(command: number) {
    return this.manualCommand === command;
  }

  enterTools(
    owner: Pick<
      VoiceSession,
      "getState" | "closeMicrophone" | "setPushToTalkPressed"
    > | null,
    command: { current: number },
  ) {
    // Invalidate delayed permission checks even if the user returns immediately.
    ++command.current;
    if (!owner) return;
    if (owner.getState().microphone === "requesting") {
      this.revoke();
      // Cancel this capture only. The user's saved entry choice is independent.
      void owner.closeMicrophone();
    }
    owner.setPushToTalkPressed(false);
  }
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
  const [speakers, setSpeakers] = useState<readonly string[]>([]);
  const anyoneSpeaking = audibleSpeech(speakers, options, state);
  const [restoreBlocked, setRestoreBlocked] = useState(false);
  const command = useRef(0);
  const [micIntent] = useState(() => new SeatMicrophoneIntent());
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
      micIntent.revoke();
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
    setSpeakers([]);
    setRestoreBlocked(false);
    if (!enabled || !accountId || !memberId || released) return;
    let active = true;
    let owner: VoiceSession | null = null;
    const intent = ++command.current;
    let restore = recheckMicrophoneOnEntry(accountId);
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
      const ptt = loadPreferences(accountId).pushToTalk;
      const allowRestore = () =>
        current() &&
        !latest.current.away &&
        document.visibilityState === "visible" &&
        loadPreferences(accountId).pushToTalk === ptt &&
        recheckMicrophoneOnEntry(accountId);
      const check = () => {
        if (!allowRestore()) cancel();
      };
      const unsubscribe = subscribeAudioPreferences(check);
      cancelRestore.current = cancel;
      document.addEventListener("visibilitychange", check);
      try {
        await target.openMicrophone(ptt, false, allowRestore);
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
        // Do not consume entry in StrictMode's discarded first effect.
        restore =
          micIntent.begin(accountId, roomId, memberId, appliedPtt.current) &&
          restore;
        let previous = initialVoiceState;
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
              {
                accountId,
                roomId,
                memberId,
                stamp: latest.current.seatStamp ?? null,
              },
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
            if (!active) return;
            if (
              previous.microphone === "requesting" &&
              (next.microphone === "armed" ||
                next.microphone === "transmitting")
            )
              micIntent.opened(next.microphone === "armed");
            if (next.microphone === "error" || next.microphoneError)
              micIntent.revoke();
            // Both the room slider and a retained call's settings can mute
            // an anonymous track. Its temporary zero cannot survive a retry.
            if (
              previous.temporaryMicGain !== 0 &&
              next.temporaryMicGain === 0 &&
              current()
            ) {
              ++command.current;
              micIntent.revoke();
              setMicrophoneOnEntry(accountId, false);
            }
            previous = next;
            setState(next);
          },
          onSpeakers: (members) => {
            if (active) setSpeakers(members);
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
    micIntent.revoke();
    setRestoreBlocked(false);
    void session.current?.closeMicrophone();
  }, [options.preferences.pushToTalk]);
  useEffect(
    () =>
      subscribeAudioPreferenceResets(() => {
        ++command.current;
        micIntent.revoke();
        setRestoreBlocked(false);
        void session.current?.closeMicrophone();
      }),
    [],
  );
  useLayoutEffect(() => {
    if (options.away) {
      cancelRestore.current?.();
      micIntent.enterTools(session.current, command);
      return;
    }
    if (!options.preferences.pushToTalk) return;
    const keyDown = (event: KeyboardEvent) => {
      // VoiceSession observes the matching keyup even if focus moved.
      if (!canStartGlobalPushToTalk(event)) return;
      const microphone = session.current?.getState().microphone;
      if (microphone !== "armed" && microphone !== "transmitting") return;
      event.preventDefault();
      session.current?.setPushToTalkPressed(true, false, "Space");
    };
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [options.preferences.pushToTalk, options.away, micIntent]);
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
    micIntent.revoke();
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
    micIntent.rememberOnSuccess(id);
    const { memberId, roomId } = latest.current;
    const current = () =>
      id === command.current &&
      session.current === owner &&
      latest.current.accountId === accountId &&
      latest.current.memberId === memberId &&
      latest.current.roomId === roomId &&
      latest.current.enabled &&
      !latest.current.away &&
      useSession.getState().account?.id === accountId &&
      useSession.getState().memberId === memberId;
    void owner.openMicrophone(ptt, true, current).then(() => {
      if (!current()) return;
      const next = owner.getState().microphone;
      if (next === "armed" || next === "transmitting")
        setMicrophoneOnEntry(accountId, true);
    });
  }

  // The settings page can also edit the retained room's mixer. Only the
  // foreground room may carry a healthy capture across an explicit edit.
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
    const silenced = changedSource && owner?.isInputSilenced();
    const blocked =
      changedSource &&
      owner &&
      (latest.current.away ||
        !latest.current.enabled ||
        latest.current.memberId !== useSession.getState().memberId ||
        !owner.canRecaptureOnSourceChange());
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
    if (silenced || blocked) {
      ++command.current;
      micIntent.revoke();
      // Keep the existing zero-gain safeguard. An interruption alone revokes
      // this seat's retry, not the user's preference for the next room.
      if (silenced) setMicrophoneOnEntry(accountId, false);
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
      const remember =
        intent.microphone === "requesting" &&
        micIntent.shouldRemember(command.current);
      ++command.current;
      owner.updateSettings(
        voiceMixSettings(
          saved,
          latest.current.transientVolumes,
          intent.activeInputDeviceId,
        ),
      );
      if (remember)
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
      if (!enabled) {
        cancelRestore.current?.();
        micIntent.revoke();
      }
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
    applyNoiseNow: () => {
      const { accountId, enabled, away } = latest.current;
      if (
        enabled &&
        !away &&
        accountId &&
        useSession.getState().account?.id === accountId
      )
        session.current?.applyNoiseNow();
    },
    changeTemporaryGain: (value: number) => {
      const accountId = latest.current.accountId;
      const owner = session.current;
      if (
        !owner ||
        !accountId ||
        useSession.getState().account?.id !== accountId
      )
        return;
      owner.setTemporaryGain(value);
    },
    closeMicrophone,
    pressToTalk: (
      pressed: boolean,
      regularRelease = false,
      source?: PushToTalkSource,
    ) => session.current?.setPushToTalkPressed(pressed, regularRelease, source),
    retry: () => {
      setReleased(false);
      setRetry((value) => value + 1);
    },
    takeOverTab: () => {
      void session.current?.takeOverTab();
    },
    disconnect: async () => {
      ++command.current;
      micIntent.revoke();
      setReleased(true);
      const stopped = session.current?.disconnect();
      setState(initialVoiceState);
      setSpeakers([]);
      await stopped;
    },
  };
}
