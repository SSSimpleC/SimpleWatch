import {
  isNoiseLevel,
  type InputProcessing,
  type NoiseLevel,
  type VoiceSettings,
} from "./types.js";

export function noiseLevelFor(
  settings: Pick<VoiceSettings, "mode" | "noiseLevel">,
): NoiseLevel {
  if (settings.mode === "original") return 0;
  // Bypass local inference without overwriting the saved dialogue level.
  if (settings.mode === "system") return 1;
  return isNoiseLevel(settings.noiseLevel) ? settings.noiseLevel : 2;
}

export function supportsVoiceIsolation(): boolean {
  try {
    const supported =
      globalThis.navigator?.mediaDevices?.getSupportedConstraints?.();
    return (
      !!supported &&
      "voiceIsolation" in supported &&
      supported.voiceIsolation === true
    );
  } catch {
    return false;
  }
}

const reported = (value: unknown) =>
  typeof value === "boolean" ? value : null;

/** A recognized constraint is not evidence that it was applied to this input. */
export function readInputProcessing(raw: MediaStreamTrack): InputProcessing {
  const settings = raw.getSettings();
  const echo: unknown = settings.echoCancellation;
  return {
    echoCancellation:
      echo === "all" || echo === "remote-only" ? echo : reported(echo),
    noiseSuppression: reported(settings.noiseSuppression),
    autoGainControl: reported(settings.autoGainControl),
    voiceIsolation:
      "voiceIsolation" in settings ? reported(settings.voiceIsolation) : null,
  };
}

/** Optional upgrade on the already-authorized microphone only. A boolean
 * echoCancellation capability does not imply support for named modes. */
export async function preferSystemEchoCancellation(
  raw: MediaStreamTrack,
  constraints: MediaTrackConstraints,
): Promise<void> {
  if (constraints.echoCancellation !== true || raw.readyState !== "live")
    return;
  try {
    const modes: unknown = raw.getCapabilities?.().echoCancellation;
    if (
      !Array.isArray(modes) ||
      !modes.includes("all") ||
      readInputProcessing(raw).echoCancellation === "all"
    )
      return;
    // applyConstraints replaces the full set, so retain exact deviceId, DSP
    // preferences and format. Our lib.dom only declares the older boolean API.
    await raw.applyConstraints({
      ...constraints,
      echoCancellation: { exact: "all" },
    } as unknown as MediaTrackConstraints);
  } catch {
    // Unsupported combinations leave the existing AEC request in place.
    // Never retry by opening another microphone or relaxing its deviceId.
  }
}
