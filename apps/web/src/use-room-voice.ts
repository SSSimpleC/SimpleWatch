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
import type { OnlineMember } from "./use-online-members.js";
import { ApiError } from "./api.js";
import {
  channelIntent,
  setChannelIntent,
  requestChannel,
} from "./channel-access.js";
import type { PushToTalkSource, VoiceSession } from "./voice/session.js";
import { ChannelEntryCues } from "./voice/sound-cues.js";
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

interface VoiceMix {
  accountId: string | null;
  preferences: AudioPreferences;
  members: readonly VoiceMember[];
  transientVolumes: Readonly<Record<string, number>>;
}
const noTransientVolumes = {};
const channel = "account-voice";

// Activity lights reflect actual senders. Local ducking follows only speech
// in this listener's mix, not SDK activity from a muted or unroutable peer.
export function audibleSpeech(
  active: readonly string[],
  options: Pick<
    VoiceMix,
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

/** A connection retry is not a login. Resume only a previously live or
 * armed microphone, and only when the key-to-talk mode still matches. */
export class ChannelMicrophoneIntent {
  private first = true;
  private liveMode: boolean | null = null;
  private manualCommand = -1;

  begin(ptt: boolean) {
    const eligible = this.first || this.liveMode === ptt;
    this.revoke();
    return eligible;
  }

  reset() {
    this.revoke();
    this.first = true;
  }

  revoke() {
    // Leaving or handing off can happen before the first connect even starts.
    this.first = false;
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
}

// sessionStorage can be copied into a new tab. Its identity is a resume
// precondition, never proof that this document may disconnect the sender.
export class ChannelLease {
  readonly microphone = new ChannelMicrophoneIntent();
  private issuedHere = false;
  previousIdentity: string | null = null;

  resume(previous: string | null) {
    this.previousIdentity = previous === "left" ? null : previous;
    this.issuedHere = false;
    if (previous === "left") this.microphone.revoke();
    else this.microphone.reset();
  }

  granted(identity: string) {
    this.previousIdentity = identity;
    this.issuedHere = true;
  }

  release() {
    const identity = this.issuedHere ? this.previousIdentity : null;
    this.previousIdentity = null;
    this.issuedHere = false;
    this.microphone.revoke();
    return identity;
  }
}

// Authenticated presence can supply a newly enabled account while its peer
// keeps the same SFU connection. Absence from presence does not imply a mute:
// the event stream can be reconnecting while the audio track is healthy.
export function extendVoiceDirectory(
  known: readonly VoiceMember[],
  online: readonly OnlineMember[],
): readonly VoiceMember[] {
  if (!known.length || !online.length) return known;
  const next = new Map(known.map((member) => [member.id, member]));
  for (const { accountId, nickname } of online) {
    if (!next.has(accountId))
      next.set(accountId, { id: accountId, accountId, nickname });
  }
  return next.size === known.length ? known : [...next.values()];
}

export function useAccountVoice(
  accountId: string | null,
  preferences: AudioPreferences,
  online: readonly OnlineMember[],
) {
  const [members, setMembers] = useState<readonly VoiceMember[]>([]);
  const options = {
    accountId,
    preferences,
    enabled: !!accountId,
    members,
    transientVolumes: noTransientVolumes,
  };
  const latest = useRef(options);
  latest.current = options;
  const session = useRef<VoiceSession | null>(null);
  const [entryCues] = useState(() => new ChannelEntryCues());
  const teardown = useRef<Promise<void>>(Promise.resolve());
  const [state, setState] = useState(initialVoiceState);
  const [diagnostics, setDiagnostics] = useState<VoiceDiagnostics | null>(null);
  const [retry, setRetry] = useState(0);
  const [releasedFor, setReleasedFor] = useState<{
    id: string | null;
    left: boolean;
  }>(() => ({ id: accountId, left: channelIntent(accountId) === "left" }));
  const released =
    releasedFor.id === accountId
      ? releasedFor.left
      : channelIntent(accountId) === "left";
  const [lease] = useState(() => new ChannelLease());
  const [speakers, setSpeakers] = useState<readonly string[]>([]);
  const anyoneSpeaking = audibleSpeech(speakers, options, state);
  const [restoreBlocked, setRestoreBlocked] = useState(false);
  const command = useRef(0);
  const micIntent = lease.microphone;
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

  useLayoutEffect(() => {
    entryCues.reset();
    const previous = channelIntent(accountId);
    lease.resume(previous);
    setReleasedFor({ id: accountId, left: previous === "left" });
    setMembers([]);
  }, [accountId]);

  useEffect(() => {
    if (!accountId || released) return;
    const extended = extendVoiceDirectory(members, online);
    if (extended === members) return;
    setMembers(extended);
    session.current?.updateMembers(extended);
  }, [accountId, released, members, online]);

  function releaseOwnership() {
    const identity = lease.release();
    cancelRestore.current?.();
    ++command.current;
    setRestoreBlocked(false);
    return identity;
  }

  function leaveChannel(notify: boolean) {
    const id = latest.current.accountId;
    if (!id || useSession.getState().account?.id !== id) return;
    const identity = releaseOwnership();
    entryCues.reset();
    setChannelIntent(id, "left");
    setReleasedFor({ id, left: true });
    void session.current?.disconnect();
    setState(initialVoiceState);
    setSpeakers([]);
    if (notify && identity) {
      const departing = requestChannel(
        id,
        { action: "leave", identity },
        channelContext,
      ).catch(() => undefined);
      // A quick rejoin must start after our own server-side release too,
      // otherwise the old leave can invalidate an in-flight grant.
      void trackVoiceOwnerRelease(id, departing);
    }
  }

  function channelContext() {
    const auth = useSession.getState();
    return auth.account && !auth.signedOut
      ? { accountId: auth.account.id, csrf: auth.adminCsrf }
      : null;
  }

  useEffect(() => {
    const release = () => {
      ++command.current;
      micIntent.revoke();
      setReleasedFor({ id: latest.current.accountId, left: true });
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
    const { accountId, enabled } = latest.current;
    // No account or an explicit leave means no active audio owner.
    setState(initialVoiceState);
    setDiagnostics(null);
    setSpeakers([]);
    setRestoreBlocked(false);
    if (!enabled || !accountId || released) return;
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
      useSession.getState().account?.id === accountId;
    const maybeRestore = async () => {
      const canRestore = () =>
        restore &&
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
        restore = micIntent.begin(appliedPtt.current) && restore;
        let previous = initialVoiceState;
        owner = new Session({
          accountId,
          channelId: channel,
          entryCues,
          cuesEnabled: () => latest.current.preferences.soundCues !== false,
          members: [...latest.current.members],
          settings: settings(),
          resolveMicrophoneGain: (deviceId) =>
            getMicrophoneGain(latest.current.preferences, deviceId),
          getCredentials: async (signal) => {
            const previousIdentity = lease.previousIdentity;
            try {
              const grant = await requestChannel(
                accountId,
                {
                  action: "credentials",
                  ...(previousIdentity ? { previousIdentity } : {}),
                },
                () => (current() ? channelContext() : null),
                signal,
              );
              signal.throwIfAborted();
              if (!current())
                throw new DOMException("语音会话已结束", "AbortError");
              if (grant.listenOnlyOnEntry) {
                restore = false;
                micIntent.revoke();
              }
              lease.granted(grant.identity);
              setChannelIntent(accountId, grant.identity);
              setMembers(grant.members);
              owner?.updateMembers(grant.members);
              return grant;
            } catch (error) {
              if (
                current() &&
                error instanceof ApiError &&
                ["VOICE_REPLACED", "SESSION_CHANGED", "UNAUTHORIZED"].includes(
                  error.code,
                )
              )
                leaveChannel(false);
              throw error;
            }
          },
          onRemoved: () => {
            if (current()) leaveChannel(false);
          },
          onState: (next) => {
            if (!active) return;
            if (
              next.connection === "other-tab" &&
              previous.connection !== "other-tab" &&
              current()
            )
              releaseOwnership();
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
  }, [options.accountId, options.enabled, released, retry]);

  useEffect(() => {
    session.current?.updateSettings(settings());
  }, [mixKey, state.activeInputDeviceId, options.preferences.soundCues]);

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
        session.current?.setMediaListening(false);
        session.current?.stopAudioShare();
        ++command.current;
        micIntent.revoke();
        setRestoreBlocked(false);
        void session.current?.closeMicrophone();
      }),
    [],
  );
  useLayoutEffect(() => {
    if (!options.enabled || released || !options.preferences.pushToTalk) return;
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
  }, [options.preferences.pushToTalk, options.enabled, released]);
  useEffect(() => {
    if (!options.enabled || released) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible")
        setDiagnostics(session.current?.getDiagnostics() ?? null);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [options.enabled, released]);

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
    if (mic !== "off" && mic !== "error") return;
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
    const current = () =>
      id === command.current &&
      session.current === owner &&
      latest.current.accountId === accountId &&
      latest.current.enabled &&
      useSession.getState().account?.id === accountId;
    void owner.openMicrophone(ptt, true, current).then(() => {
      if (!current()) return;
      const next = owner.getState().microphone;
      if (next === "armed" || next === "transmitting")
        setMicrophoneOnEntry(accountId, true);
    });
  }

  // Both the global mixer and the dedicated settings page share this edit path.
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
      (!latest.current.enabled || !owner.canRecaptureOnSourceChange());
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
      // this retry, not the user's preference for the next sign-in.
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
    setMediaListening: (enabled: boolean) => {
      const { accountId } = latest.current;
      if (
        !accountId ||
        useSession.getState().account?.id !== accountId ||
        useSession.getState().signedOut
      )
        return false;
      if (!session.current?.setMediaListening(enabled)) return false;
      if (enabled) {
        ++command.current;
        cancelRestore.current?.();
        micIntent.revoke();
        setRestoreBlocked(false);
      }
      return true;
    },
    refreshSharedAudio: () =>
      session.current?.refreshSharedAudio() ?? Promise.resolve(false),
    retryOutputDevice: () => {
      void session.current?.retryOutputDevice();
    },
    enableAudio: () => {
      void session.current?.enableAudio();
    },
    toggleMicrophone,
    changeShareGain: (gain: number) => {
      const { accountId } = latest.current;
      if (
        !accountId ||
        !Number.isFinite(gain) ||
        useSession.getState().account?.id !== accountId ||
        useSession.getState().signedOut
      )
        return;
      const shareGain = Math.max(0, Math.min(200, Math.round(gain)));
      const owner = session.current;
      if (
        owner &&
        owner.getState().audioShare &&
        owner.getState().audioShare !== "idle"
      )
        owner.setShareGain(shareGain);
      savePreferences((current) => ({ ...current, shareGain }), accountId);
    },
    startAudioShare: () => {
      const { accountId, enabled } = latest.current;
      if (
        !enabled ||
        !accountId ||
        useSession.getState().account?.id !== accountId ||
        useSession.getState().signedOut ||
        released
      )
        return;
      void session.current?.startAudioShare();
    },
    cancelPendingShare: () => session.current?.cancelPendingShare(),
    stopAudioShare: () => session.current?.stopAudioShare(),
    applyNoiseNow: () => {
      const { accountId, enabled } = latest.current;
      if (
        enabled &&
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
    joined: Boolean(accountId) && !released,
    retry: () => {
      if (accountId && released) {
        // A refresh with a stored leave skipped begin(). Rejoining is not
        // a new login, even when this is the document's first connection.
        releaseOwnership();
        setChannelIntent(accountId, null);
        setReleasedFor({ id: accountId, left: false });
      }
      setRetry((value) => value + 1);
    },
    takeOverTab: () => {
      const owner = session.current;
      if (
        !accountId ||
        useSession.getState().account?.id !== accountId ||
        owner?.getState().connection !== "other-tab"
      )
        return;
      releaseOwnership();
      setChannelIntent(accountId, null);
      void owner.takeOverTab();
    },
    removeParticipant: async (target: string, identity: string) => {
      const auth = useSession.getState();
      if (
        !accountId ||
        auth.account?.id !== accountId ||
        auth.account.role !== "host" ||
        target === accountId
      )
        throw new Error("主持账号已变化");
      const current = () =>
        session.current
          ?.getState()
          .participants.some(
            (p) =>
              p.connected && p.accountId === target && p.identity === identity,
          )
          ? channelContext()
          : null;
      if (!current()) throw new Error("对方的语音连接已变化");
      // Keep the captured identity: a rapid rejoin must not change the target.
      await requestChannel(
        accountId,
        { action: "remove", accountId: target, identity },
        channelContext,
      );
    },
    disconnect: () => leaveChannel(true),
  };
}
