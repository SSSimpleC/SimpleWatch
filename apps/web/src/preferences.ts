import type { VoiceMode, VoiceSettings } from "./voice/types.js";
import { isNoiseLevel, type NoiseLevel } from "./voice/types.js";
import { noiseLevelFor } from "./voice/input-processing.js";

export type { VoiceMode };
/** Mixer controls describe the single edit, never a full rendered snapshot. */
export type AudioPreferenceEdit = (
  current: AudioPreferences,
) => AudioPreferences;

export interface AudioPreferences {
  programVolume: number;
  callVolume: number;
  previousCallVolume: number;
  previousProgramVolume: number;
  inputDeviceId: string;
  outputDeviceId: string;
  // Deliberate local intent, never a claim about permission or live capture.
  microphoneOnEntry: boolean;
  pushToTalk: boolean;
  autoDuck: boolean;
  soundCues?: boolean;
  noiseLevel?: NoiseLevel;
  duckPercent: number;
  mode: VoiceMode;
  participantVolumes: Record<string, number>;
  shareGain?: number;
  sharedVolumes?: Record<string, number>;
  participantPreviousVolumes: Record<string, number>;
  microphoneGains: Record<string, number>;
}

const legacyKey = "simplewatch.audio-preferences.v1";
const prefix = "simplewatch.audio-preferences.v2:";
const defaultDuckPercent = 50;
const maximumStoredLength = 32_768;
const maximumEntries = 64;
const accountPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const listeners = new Set<() => void>();
const resetListeners = new Set<() => void>();
const memory = new Map<string, AudioPreferences>();
const anonymousDefaults = createDefaultAudioPreferences();
// A failed storage operation may leave an old "open" on disk. Do not trust it
// again in this page until we have replaced it with a new local choice.
const untrustedRecords = new Set<string>();
let incompleteReset = false;

export function createDefaultAudioPreferences(): AudioPreferences {
  return {
    programVolume: 100,
    callVolume: 50,
    previousCallVolume: 50,
    previousProgramVolume: 100,
    inputDeviceId: "",
    outputDeviceId: "",
    microphoneOnEntry: false,
    pushToTalk: false,
    autoDuck: false,
    duckPercent: defaultDuckPercent,
    mode: "dialogue",
    soundCues: true,
    noiseLevel: 2,
    participantVolumes: {},
    shareGain: 100,
    sharedVolumes: {},
    participantPreviousVolumes: {},
    microphoneGains: {},
  };
}

/** Shared by reactive updates and explicit playback-unlock gestures. */
export function programOutputVolume(
  preferences: Pick<
    AudioPreferences,
    "programVolume" | "autoDuck" | "duckPercent"
  >,
  anyoneSpeaking: boolean,
): number {
  const level = Number.isFinite(preferences.programVolume)
    ? clamp(preferences.programVolume, 100) / 100
    : 1;
  if (!preferences.autoDuck || !anyoneSpeaking) return level;
  const reduction = Number.isFinite(preferences.duckPercent)
    ? clamp(preferences.duckPercent, 100)
    : defaultDuckPercent;
  return level * ((100 - reduction) / 100);
}

/** Only change local output; playback position and transport belong to sync. */
export function applyProgramOutput(
  video: Pick<HTMLMediaElement, "volume" | "muted">,
  { level, priming }: { level: number; priming: boolean },
): boolean {
  // Muting a paused-frame decode is temporary and must not override the
  // listener's mute. Use muted as well as volume for mobile playback.
  const muted = priming || level === 0;
  if (muted && !video.muted) video.muted = true;
  if (video.volume !== level) {
    try {
      video.volume = level;
    } catch {
      // Locked-volume browsers still expose mute. The program bus handles
      // intermediate levels after its user gesture has unlocked Web Audio.
    }
  }
  // Some platforms accept the assignment but still report an immutable 1.
  // A missing or suspended gain bus must not turn a quiet mix into full volume.
  const locked =
    level > 0 && level < 1 && Math.abs(video.volume - level) > 0.01;
  if (locked && !video.muted) video.muted = true;
  if (!muted && !locked && video.muted) video.muted = false;
  return !locked;
}

export function audioPreferencesKey(accountId: string): string | null {
  return accountPattern.test(accountId) ? `${prefix}${accountId}` : null;
}

function readStored(key: string): AudioPreferences | null {
  if (incompleteReset || untrustedRecords.has(key)) return null;
  try {
    return decodeStoredPreferences(
      localStorage.getItem(key),
      key.slice(prefix.length),
    );
  } catch {
    untrustedRecords.add(key);
    return null;
  }
}

/** This module never searches storage for an account; identity comes from auth. */
export function loadPreferences(accountId?: string | null): AudioPreferences {
  const key = accountId ? audioPreferencesKey(accountId) : null;
  if (!key) return anonymousDefaults;
  const cached = memory.get(key);
  if (cached) return cached;
  // Keep invalidation active in the lobby, too. EventTarget deduplicates the
  // same listener; the cache and its listener both live for this document.
  if (typeof window !== "undefined")
    window.addEventListener("storage", receiveStorageChange);
  try {
    // The old shared record cannot be attributed to the current person.
    localStorage.removeItem(legacyKey);
  } catch {
    // Private mode / blocked storage still supports this page's settings.
  }
  const next = readStored(key) ?? createDefaultAudioPreferences();
  memory.set(key, next);
  return next;
}

/** A cached flag alone is never authority to open a real device. */
export function recheckMicrophoneOnEntry(accountId: string): boolean {
  const key = audioPreferencesKey(accountId);
  if (!key) return false;
  const cached = loadPreferences(accountId);
  const fresh = readStored(key);
  return (
    cached.microphoneOnEntry &&
    fresh?.microphoneOnEntry === true &&
    cached.pushToTalk === fresh.pushToTalk &&
    cached.noiseLevel === fresh.noiseLevel &&
    cached.inputDeviceId === fresh.inputDeviceId &&
    cached.mode === fresh.mode
  );
}

export function savePreferences(
  preferences: AudioPreferences | AudioPreferenceEdit,
  accountId?: string | null,
): void {
  const key = accountId ? audioPreferencesKey(accountId) : null;
  if (!key) return;
  const previous = loadPreferences(accountId);
  const fresh = readStored(key);
  // A storage event is asynchronous: another window may have muted this
  // input between render and click. Apply the edit to its latest levels.
  const base = fresh ?? previous;
  const next = validatePreferences(
    typeof preferences === "function" ? preferences(base) : preferences,
  );
  if (!next) return;
  // Mixer callbacks may hold a snapshot from before a mute, including a
  // different tab's mute. Changing PTT never authorizes always-on capture.
  next.microphoneOnEntry =
    fresh?.microphoneOnEntry === true &&
    fresh.pushToTalk === next.pushToTalk &&
    previous.pushToTalk === next.pushToTalk;
  next.previousCallVolume =
    next.callVolume || base.callVolume || next.previousCallVolume;
  next.previousProgramVolume =
    next.programVolume || base.programVolume || next.previousProgramVolume;
  persist(key, next);
}

/** Only explicit microphone actions may create an auto-open instruction. */
export function setMicrophoneOnEntry(
  accountId: string,
  enabled: boolean,
): void {
  const key = audioPreferencesKey(accountId);
  if (!key) return;
  const current = loadPreferences(accountId);
  const fresh = readStored(key);
  const next = {
    ...(fresh ??
      validatePreferences(current) ??
      createDefaultAudioPreferences()),
    microphoneOnEntry:
      enabled === true &&
      !incompleteReset &&
      (!fresh || fresh.pushToTalk === current.pushToTalk),
  };
  persist(key, next);
}

function persist(key: string, next: AudioPreferences): void {
  try {
    const serialized = serializePreferences(key, next);
    if (serialized.length > maximumStoredLength)
      throw new Error("Audio preferences too large");
    localStorage.setItem(key, serialized);
    untrustedRecords.delete(key);
  } catch {
    untrustedRecords.add(key);
    next.microphoneOnEntry = false;
    try {
      localStorage.removeItem(key);
    } catch {
      /* Storage is disabled. */
    }
  }
  memory.set(key, next);
  notifyListeners();
}

export function subscribeAudioPreferences(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined")
    window.addEventListener("storage", receiveStorageChange);
  return () => {
    listeners.delete(listener);
  };
}

function receiveStorageChange(event: StorageEvent): void {
  if (event.key === null) memory.clear();
  else if (event.key.startsWith(prefix)) memory.delete(event.key);
  else return;
  if (event.newValue === null) notifyResetListeners();
  notifyListeners();
}

/** A reset must also stop an active microphone; ordinary slider changes do not. */
export function subscribeAudioPreferenceResets(
  listener: () => void,
): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

function notifyResetListeners(): void {
  for (const listener of resetListeners) listener();
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

/** Clear all accounts' local sound settings without displaying their identities. */
export function clearAudioPreferences(): void {
  memory.clear();
  try {
    for (const key of storageKeys(localStorage)) {
      if (key === legacyKey || key.startsWith(prefix))
        localStorage.removeItem(key);
    }
    incompleteReset = false;
    untrustedRecords.clear();
  } catch {
    // An inaccessible account record cannot be considered a valid opt-in.
    incompleteReset = true;
  }
  notifyResetListeners();
  notifyListeners();
}

/** Called when leaving locally; the server response may still be in flight. */
export function purgeNonAudioStorage(): void {
  try {
    for (const key of storageKeys(localStorage)) {
      if (!key.startsWith("simplewatch.")) continue;
      const accountId = key.startsWith(prefix) ? key.slice(prefix.length) : "";
      const safe =
        !incompleteReset && accountPattern.test(accountId)
          ? decodeStoredPreferences(
              localStorage.getItem(key),
              key.slice(prefix.length),
            )
          : null;
      if (safe) {
        if (untrustedRecords.has(key)) safe.microphoneOnEntry = false;
        localStorage.setItem(key, serializePreferences(key, safe));
      } else {
        localStorage.removeItem(key);
        memory.delete(key);
      }
    }
  } catch {
    // Storage restrictions must not prevent logout and media teardown.
  }
  try {
    for (const key of storageKeys(sessionStorage)) {
      if (key.startsWith("simplewatch.")) sessionStorage.removeItem(key);
    }
  } catch {
    // In-memory credentials are cleared independently by the auth owner.
  }
  notifyListeners();
}

function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

export function getMicrophoneGain(
  preferences: AudioPreferences,
  deviceId = preferences.inputDeviceId,
): number {
  // A default alias can point at a different physical microphone tomorrow.
  // Never reuse its gain for a newly discovered or unidentified device.
  if (!isRememberableMicrophoneDevice(deviceId)) return 100;
  return preferences.microphoneGains[deviceId] ?? 100;
}

/** Program-only controls must never reschedule voice or microphone gains. */
export function voiceMixSettings(
  preferences: AudioPreferences,
  transientVolumes: Readonly<Record<string, number>>,
  activeDeviceId: string,
): VoiceSettings {
  return {
    masterVolume: preferences.callVolume,
    participantVolumes: {
      ...preferences.participantVolumes,
      ...transientVolumes,
    },
    ...sharedVolumeSettings(preferences.sharedVolumes),
    shareGain: preferences.shareGain ?? 100,
    // Only a mute follows an exact selection onto an unidentified track.
    microphoneGain:
      !activeDeviceId && getMicrophoneGain(preferences) === 0
        ? 0
        : getMicrophoneGain(preferences, activeDeviceId),
    inputDeviceId: preferences.inputDeviceId,
    ...(preferences.outputDeviceId
      ? { outputDeviceId: preferences.outputDeviceId }
      : {}),
    mode: preferences.mode,
    noiseLevel: noiseLevelFor(preferences),
  };
}

export function isRememberableMicrophoneDevice(deviceId: string): boolean {
  return (
    validDeviceKey(deviceId) &&
    !["system-default", "default", "communications"].includes(deviceId)
  );
}

export function withMicrophoneGain(
  preferences: AudioPreferences,
  gain: number,
  deviceId = preferences.inputDeviceId,
): AudioPreferences {
  if (!isRememberableMicrophoneDevice(deviceId) || !Number.isFinite(gain))
    return preferences;
  return {
    ...preferences,
    microphoneGains: {
      ...preferences.microphoneGains,
      [deviceId]: clamp(gain, 200),
    },
  };
}

/** A shared tab is independent of its owner's microphone. No guest IDs or
 * device aliases may be stored as persistent mix controls. */
export function withSharedVolume(
  preferences: AudioPreferences,
  accountId: string,
  volume: number,
): AudioPreferences {
  if (!accountPattern.test(accountId) || !Number.isFinite(volume))
    return preferences;
  return {
    ...preferences,
    sharedVolumes: {
      ...preferences.sharedVolumes,
      [accountId]: clamp(volume, 200),
    },
  };
}

export function sharedVolumeSettings(
  volumes: VoiceSettings["sharedVolumes"],
): Pick<VoiceSettings, "sharedVolumes"> {
  const sharedVolumes: Record<string, number> = {};
  for (const [accountId, volume] of Object.entries(volumes ?? {})) {
    if (accountPattern.test(accountId) && Number.isFinite(volume))
      sharedVolumes[accountId] = clamp(volume, 200);
  }
  return Object.keys(sharedVolumes).length ? { sharedVolumes } : {};
}

export function withParticipantVolume(
  preferences: AudioPreferences,
  accountId: string,
  volume: number,
): AudioPreferences {
  if (!accountPattern.test(accountId) || !Number.isFinite(volume))
    return preferences;
  const next = clamp(volume, 500);
  const previous = preferences.participantVolumes[accountId] ?? 100;
  return {
    ...preferences,
    participantVolumes: {
      ...preferences.participantVolumes,
      [accountId]: next,
    },
    participantPreviousVolumes: {
      ...preferences.participantPreviousVolumes,
      [accountId]:
        next > 0
          ? next
          : previous > 0
            ? previous
            : (preferences.participantPreviousVolumes[accountId] ?? 100),
    },
  };
}

export function toggleParticipantVolume(
  preferences: AudioPreferences,
  accountId: string,
): AudioPreferences {
  const current = preferences.participantVolumes[accountId] ?? 100;
  const previous = preferences.participantPreviousVolumes[accountId] ?? 100;
  return withParticipantVolume(
    preferences,
    accountId,
    current > 0 ? 0 : previous > 0 ? previous : 100,
  );
}

// Keep the on-disk v3 contract readable by tabs opened before this release.
// The local account never receives its own share: its entry is the send fader.
// Never feed that entry back into the remote participants' mixer.
function serializePreferences(key: string, settings: AudioPreferences) {
  const { shareGain = 100, ...preferences } = settings;
  const owner = key.slice(prefix.length);
  const levels = { ...preferences.sharedVolumes };
  if (shareGain === 100) delete levels[owner];
  else levels[owner] = shareGain;
  return JSON.stringify({
    version: 3,
    preferences: { ...preferences, sharedVolumes: levels },
  });
}

function decodeStoredPreferences(
  value: string | null,
  owner: string,
): AudioPreferences | null {
  if (!value || value.length > maximumStoredLength) return null;
  try {
    const envelope: unknown = JSON.parse(value);
    if (
      !isRecord(envelope) ||
      !hasOnlyKeys(envelope, ["version", "preferences"])
    )
      return null;
    if (
      (envelope.version !== 2 && envelope.version !== 3) ||
      !isRecord(envelope.preferences)
    )
      return null;
    // Earlier v2 records only stored the switch. Default the new field alone
    // so missing required fields and unexpected keys are still rejected.
    const settings = validatePreferences({
      duckPercent: defaultDuckPercent,
      microphoneOnEntry: false,
      outputDeviceId: "",
      previousCallVolume: 50,
      previousProgramVolume: 100,
      ...envelope.preferences,
    });
    // The old opt-in was scoped to entry into a screening. It did not
    // grant permission to transmit in the lobby, settings or the studio.
    if (settings && envelope.version === 2) settings.microphoneOnEntry = false;
    if (
      settings?.sharedVolumes &&
      Object.hasOwn(settings.sharedVolumes, owner)
    ) {
      settings.shareGain = settings.sharedVolumes[owner]!;
      delete settings.sharedVolumes[owner];
    }
    return settings;
  } catch {
    return null;
  }
}

function validatePreferences(value: unknown): AudioPreferences | null {
  if (
    !isRecord(value) ||
    // Legacy v2/v3 records predate tab volume. Keep exact-key validation for
    // all existing fields, including the microphone opt-in.
    !hasOnlyKeys({ shareGain: 100, sharedVolumes: {}, ...value }, [
      "programVolume",
      "callVolume",
      "previousCallVolume",
      "previousProgramVolume",
      "outputDeviceId",
      "microphoneOnEntry",
      "inputDeviceId",
      "pushToTalk",
      "autoDuck",
      "duckPercent",
      "soundCues",
      "noiseLevel",
      "mode",
      "participantVolumes",
      "sharedVolumes",
      "shareGain",
      "participantPreviousVolumes",
      "microphoneGains",
    ])
  )
    return null;
  if (
    (value.shareGain !== undefined && !isFiniteNumber(value.shareGain)) ||
    !isFiniteNumber(value.programVolume) ||
    !isFiniteNumber(value.callVolume) ||
    !isFiniteNumber(value.previousCallVolume) ||
    !isFiniteNumber(value.previousProgramVolume) ||
    typeof value.microphoneOnEntry !== "boolean" ||
    typeof value.outputDeviceId !== "string" ||
    (value.outputDeviceId !== "" &&
      !isRememberableMicrophoneDevice(value.outputDeviceId)) ||
    typeof value.inputDeviceId !== "string" ||
    (value.inputDeviceId !== "" && !validDeviceKey(value.inputDeviceId)) ||
    typeof value.pushToTalk !== "boolean" ||
    typeof value.autoDuck !== "boolean" ||
    (value.soundCues !== undefined && typeof value.soundCues !== "boolean") ||
    (value.noiseLevel !== undefined && !isNoiseLevel(value.noiseLevel)) ||
    !isFiniteNumber(value.duckPercent) ||
    (value.mode !== "dialogue" &&
      value.mode !== "original" &&
      value.mode !== "system")
  )
    return null;
  const participantVolumes = validateLevels(
    value.participantVolumes,
    500,
    (key) => accountPattern.test(key),
  );
  const sharedVolumes =
    value.sharedVolumes === undefined
      ? {}
      : validateLevels(value.sharedVolumes, 200, (key) =>
          accountPattern.test(key),
        );
  const participantPreviousVolumes = validateLevels(
    value.participantPreviousVolumes,
    500,
    (key) => accountPattern.test(key),
  );
  const microphoneGains = validateLevels(
    value.microphoneGains,
    200,
    validDeviceKey,
  );
  if (
    !participantVolumes ||
    !sharedVolumes ||
    !participantPreviousVolumes ||
    !microphoneGains
  )
    return null;
  return {
    programVolume: clamp(value.programVolume, 100),
    callVolume: clamp(value.callVolume, 100),
    previousCallVolume: clamp(value.previousCallVolume, 100) || 50,
    previousProgramVolume: clamp(value.previousProgramVolume, 100) || 100,
    inputDeviceId: value.inputDeviceId,
    outputDeviceId: value.outputDeviceId,
    microphoneOnEntry: value.microphoneOnEntry,
    pushToTalk: value.pushToTalk,
    autoDuck: value.autoDuck,
    soundCues: value.soundCues !== false,
    noiseLevel: isNoiseLevel(value.noiseLevel) ? value.noiseLevel : 2,
    duckPercent: clamp(value.duckPercent, 100),
    mode: value.mode,
    participantVolumes,
    sharedVolumes,
    shareGain: clamp(value.shareGain ?? 100, 200),
    participantPreviousVolumes,
    microphoneGains,
  };
}

function validateLevels(
  value: unknown,
  maximum: number,
  validKey: (key: string) => boolean,
): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > maximumEntries) return null;
  const result: Record<string, number> = {};
  for (const [key, level] of entries) {
    if (!validKey(key) || !isFiniteNumber(level)) return null;
    result[key] = clamp(level, maximum);
  }
  return result;
}

function validDeviceKey(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    }) &&
    !["__proto__", "constructor", "prototype"].includes(value)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, maximum: number): number {
  return Math.round(Math.min(maximum, Math.max(0, value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}
