import type { ConnectionQuality } from "livekit-client";
import type { MicRate } from "./microphone-rate.js";
import type { VoiceSinkState } from "./audio-graph.js";

export type VoiceMode = "dialogue" | "original" | "system";
export type ShareSource = "tab" | "application";

/** Browser-reported settings on the raw microphone, not a vendor DSP identity. */
export interface InputProcessing {
  echoCancellation: boolean | "all" | "remote-only" | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  voiceIsolation: boolean | null;
}

export type NoiseLevel = 0 | 1 | 2 | 3 | 4;
export type NoiseState =
  | "off"
  | "system"
  | "loading"
  | "waiting"
  | "active"
  | "fallback";
export const isNoiseLevel = (level: unknown): level is NoiseLevel =>
  typeof level === "number" &&
  Number.isInteger(level) &&
  level >= 0 &&
  level <= 4;

export interface VoiceSettings {
  masterVolume: number;
  participantVolumes: Readonly<Record<string, number>>;
  shareGain?: number;
  sharedVolumes?: Readonly<Record<string, number>>;
  microphoneGain: number;
  inputDeviceId: string;
  outputDeviceId?: string;
  mode: VoiceMode;
  noiseLevel?: NoiseLevel;
}

export interface VoiceMember {
  id: string;
  accountId: string | null;
  nickname: string;
}

export type VoiceConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "other-tab"
  | "unsupported"
  | "error"
  | "closed";
export type VoiceOutputState =
  | "awaiting-gesture"
  | "running"
  | "interrupted"
  | "failed";
export type VoiceMicrophoneState =
  | "off"
  | "requesting"
  | "armed"
  | "transmitting"
  | "error";
// Orthogonal to ownership: a blocked sender still has a closable microphone.
export type VoiceMicrophoneIssue =
  | "connecting"
  | "recovering"
  | "interrupted"
  | "unpublished";

export interface VoiceParticipantState {
  /** Current RTC lease only. Never put this in preferences or diagnostics. */
  identity?: string;
  sharingAudio?: boolean;
  memberId: string;
  accountId: string | null;
  nickname: string;
  connected: boolean;
  connectionQuality: ConnectionQuality | null;
  microphoneEnabled: boolean;
  subscribed: boolean;
  muted: boolean;
  speaking: boolean;
  level: number;
}

export interface VoiceSessionState {
  mediaListening?: boolean;
  inputProcessing?: InputProcessing | null;
  audioShare?: "selecting" | "publishing" | "live" | "idle";
  audioShareSource?: ShareSource | null;
  activeShareGain?: number | null;
  audioShareInterrupted?: boolean;
  audioShareError?: string | null;
  noiseState?: NoiseState;
  temporaryMicGain?: number;
  connection: VoiceConnectionState;
  localConnectionQuality: ConnectionQuality | null;
  localMicrophoneEnabled: boolean;
  sink?: VoiceSinkState;
  output: VoiceOutputState;
  microphone: VoiceMicrophoneState;
  microphoneIssue?: VoiceMicrophoneIssue | null;
  participants: readonly VoiceParticipantState[];
  inputLevel: number;
  inputOverloaded: boolean;
  outputOverloaded: boolean;
  captureChannels: 1 | 2 | null;
  captureChannelsConfirmed: boolean;
  activeInputDeviceId: string;
  error: string | null;
  microphoneError: string | null;
}

export interface VoiceCredentials {
  url: string;
  token: string;
}

export interface VoiceDiagnostics {
  version: 1;
  connection: VoiceConnectionState;
  output: VoiceOutputState;
  microphone: VoiceMicrophoneState;
  mode: VoiceMode;
  targetBitrateKbps: MicRate;
  captureChannels: 1 | 2 | null;
  captureChannelsConfirmed: boolean;
  contextState: string;
  contextRateHz?: number | null;
  shareCaptureHz?: number | null;
  shareSendKbps?: number | null;
  shareReceiveKbps?: number | null;
  shareLossPercent?: number | null;
  shareConcealmentPercent?: number | null;
  shareStretchPercent?: number | null;
  inputLevel: number;
  inputOverloaded: boolean;
  outputOverloaded: boolean;
  sendBitrateKbps: number | null;
  receiveBitrateKbps: number | null;
  packetLossPercent: number | null;
  jitterMs: number | null;
  jitterBufferMs: number | null;
  concealedSamples: number | null;
  roundTripTimeMs: number | null;
  receivedTrackCount: number;
  sampledAtMs: number | null;
}

export const initialVoiceState: VoiceSessionState = {
  connection: "idle",
  localConnectionQuality: null,
  localMicrophoneEnabled: false,
  output: "awaiting-gesture",
  microphone: "off",
  microphoneIssue: null,
  participants: [],
  inputLevel: 0,
  inputOverloaded: false,
  outputOverloaded: false,
  captureChannels: null,
  captureChannelsConfirmed: false,
  activeInputDeviceId: "",
  error: null,
  microphoneError: null,
};
