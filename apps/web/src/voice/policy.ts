import type { TrackPublishOptions } from "livekit-client";
import type { VoiceMember, VoiceMode, VoiceSettings } from "./types.js";
import { noiseLevelFor, supportsVoiceIsolation } from "./input-processing.js";
import {
  isRememberableMicrophoneDevice,
  sharedVolumeSettings,
} from "../preferences.js";

export { noiseLevelFor };

// Capture is a preference. The processor enforces mono even on stereo devices.
export const MICROPHONE_CHANNELS = 1;

export function volumeGain(
  value: number,
  maximum: number,
  fallback = 100,
): number {
  return (
    Math.min(maximum, Math.max(0, Number.isFinite(value) ? value : fallback)) /
    100
  );
}

export function normalizeVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const participantVolumes: Record<string, number> = {};
  for (const [id, value] of Object.entries(settings.participantVolumes)) {
    participantVolumes[id] = volumeGain(value, 500) * 100;
  }
  return {
    masterVolume: volumeGain(settings.masterVolume, 100, 50) * 100,
    participantVolumes,
    ...sharedVolumeSettings(settings.sharedVolumes),
    shareGain: volumeGain(settings.shareGain ?? 100, 200) * 100,
    microphoneGain: volumeGain(settings.microphoneGain, 200) * 100,
    inputDeviceId: settings.inputDeviceId,
    ...(settings.outputDeviceId
      ? { outputDeviceId: settings.outputDeviceId }
      : {}),
    mode:
      settings.mode === "original" || settings.mode === "system"
        ? settings.mode
        : "dialogue",
    noiseLevel: noiseLevelFor(settings),
  };
}

export function captureConstraints(
  settings: Pick<VoiceSettings, "mode" | "inputDeviceId" | "noiseLevel">,
  relaxed = false,
): MediaTrackConstraints {
  const speech = settings.mode !== "original";
  const system = settings.mode === "system";
  return {
    echoCancellation: speech,
    noiseSuppression: noiseLevelFor(settings) > 0,
    autoGainControl: speech,
    ...(system && !relaxed && supportsVoiceIsolation()
      ? { voiceIsolation: { ideal: true } }
      : {}),
    ...(settings.inputDeviceId
      ? { deviceId: { exact: settings.inputDeviceId } }
      : {}),
    ...(!relaxed ? { channelCount: { ideal: MICROPHONE_CHANNELS } } : {}),
  };
}

export function captureChannels(settings: MediaTrackSettings): {
  channels: 1 | 2;
  confirmed: boolean;
} {
  return {
    channels: settings.channelCount === 2 ? 2 : 1,
    confirmed: settings.channelCount === 1 || settings.channelCount === 2,
  };
}

/** Missing or rejected enumeration is not evidence that a device was removed. */
export async function enumerateVoiceDevices(): Promise<
  MediaDeviceInfo[] | null
> {
  try {
    return (await navigator.mediaDevices?.enumerateDevices?.()) ?? null;
  } catch {
    return null;
  }
}

/** Anonymous tracks can honor an exact request without exposing a stable ID.
 * Never copy a saved gain to them, or let unity gain bypass an explicit mute. */
export function inputSelectionIssue(
  requested: string,
  actual: string,
  gainFor: (deviceId: string) => number,
): string | null {
  if (!isRememberableMicrophoneDevice(requested)) return null;
  if (actual && actual !== requested)
    return "实际麦克风与所选设备不一致，请重新选择输入设备";
  if (!actual && gainFor(requested) === 0)
    return "无法确认所选麦克风，且该设备增益为 0%，请检查输入设备和增益";
  return null;
}

/** Browser aliases are routes, not stable identities for per-microphone gain. */
export function concreteInputDeviceId(
  settings: MediaTrackSettings,
  devices: ReadonlyArray<
    Pick<MediaDeviceInfo, "kind" | "deviceId" | "groupId">
  > = [],
): string {
  const concrete = (id: string | undefined): id is string =>
    Boolean(id && isRememberableMicrophoneDevice(id));
  if (concrete(settings.deviceId)) return settings.deviceId;
  if (!settings.groupId) return "";
  const matches = new Set(
    devices
      .filter(
        (device) =>
          device.kind === "audioinput" &&
          device.groupId === settings.groupId &&
          concrete(device.deviceId),
      )
      .map((device) => device.deviceId),
  );
  // Some drivers expose several microphones in one group; do not guess.
  return matches.size === 1 ? [...matches][0]! : "";
}

export function voicePublishOptions(
  mode: VoiceMode,
  initial: 128 | 96 = 96,
): TrackPublishOptions {
  return {
    audioPreset: { maxBitrate: initial * 1000, priority: "high" },
    forceStereo: false,
    dtx: mode !== "original",
    red: mode !== "original",
  };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Presentation mapping only. Server membership remains the authority. */
export function memberForIdentity(
  identity: string,
  members: readonly VoiceMember[],
): VoiceMember | undefined {
  const parts = identity.split(":");
  if (parts[0] === "v3") {
    if (
      parts.length !== 3 ||
      !uuid.test(parts[1] ?? "") ||
      !uuid.test(parts[2] ?? "")
    )
      return undefined;
    return members.find(
      (entry) => entry.accountId === parts[1] && entry.id === entry.accountId,
    );
  }
  const memberId =
    parts.length === 4 &&
    parts[0] === "v2" &&
    uuid.test(parts[1] ?? "") &&
    uuid.test(parts[2] ?? "") &&
    /^\d+$/.test(parts[3] ?? "")
      ? parts[1]
      : uuid.test(identity)
        ? identity
        : undefined;
  return memberId
    ? members.find((member) => member.id === memberId)
    : undefined;
}

export function isPermissionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    ["NotAllowedError", "SecurityError"].includes(error.name)
  );
}

export function isRelaxableCaptureError(error: unknown): boolean {
  return error instanceof Error && error.name === "OverconstrainedError";
}
