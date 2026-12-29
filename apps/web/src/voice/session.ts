import {
  DisconnectReason,
  LocalAudioTrack,
  Room,
  RoomEvent,
  Track,
  type LocalTrack,
  type RemoteAudioTrack,
  type RemoteParticipant,
} from "livekit-client";
import { MicrophoneGainProcessor, VoiceAudioGraph } from "./audio-graph.js";
import { ApiError } from "../api.js";
import type { ChannelEntryCues } from "./sound-cues.js";
import {
  captureChannels,
  captureConstraints,
  concreteInputDeviceId,
  enumerateVoiceDevices,
  inputSelectionIssue,
  isPermissionError,
  isRelaxableCaptureError,
  memberForIdentity,
  noiseLevelFor,
  normalizeVoiceSettings,
  voicePublishOptions,
} from "./policy.js";
import {
  emptyVoiceStats,
  VoiceStatsAccumulator,
  type VoiceStatsSample,
} from "./stats.js";
import { VoiceTabCoordinator } from "./tab-coordinator.js";
import {
  initialVoiceState,
  type VoiceCredentials,
  type VoiceDiagnostics,
  type VoiceMember,
  type VoiceMicrophoneIssue,
  type VoiceSessionState,
  type VoiceSettings,
} from "./types.js";

export interface VoiceSessionOptions {
  accountId: string;
  channelId: string;
  members: readonly VoiceMember[];
  settings: VoiceSettings;
  getCredentials: (signal: AbortSignal) => Promise<VoiceCredentials>;
  entryCues?: ChannelEntryCues;
  cuesEnabled?: () => boolean;
  onState: (state: VoiceSessionState) => void;
  onRemoved?: () => void;
  onSpeakers?: (memberIds: readonly string[]) => void;
  resolveMicrophoneGain?: (deviceId: string) => number;
}

// Numeric sources are pointerIds (including 0). The first accepted down owns
// the turn, even while the SDK is still unmuting.
export type PushToTalkSource = "Space" | "Enter" | "NumpadEnter" | number;
const captureRelease = { capture: true };

interface RemoteVoice {
  track: RemoteAudioTrack;
  identity: string;
  publication: { readonly isMuted: boolean };
}

interface MicrophoneCapture {
  raw: MediaStreamTrack;
  deviceId: string;
  groupId: string;
  local: LocalAudioTrack;
  processor: MicrophoneGainProcessor;
  room: Room;
  pushToTalk: boolean;
  republishing: boolean;
}

// SDK 2.23's public LocalAudioTrack extends LocalTrack, but its processor declaration
// is not assignable under exactOptionalPropertyTypes. Preserve the object (not raw track).
function sdkTrack(track: LocalAudioTrack): LocalTrack {
  return track as unknown as LocalTrack;
}

/** One owner of the account's voice resources. It never accesses the program video element. */
export class VoiceSession {
  private settings: VoiceSettings;
  private members: readonly VoiceMember[];
  private state: VoiceSessionState = { ...initialVoiceState };
  private readonly tabs: VoiceTabCoordinator;
  private room: Room | null = null;
  private graph: VoiceAudioGraph | null = null;
  private preparingInput: MediaStreamTrack | null = null;
  private deviceCheckPending = false;
  private capture: MicrophoneCapture | null = null;
  private readonly remotes = new Map<string, RemoteVoice>();
  // Member IDs survive device handoff; an active speaker belongs to one RTC identity.
  private speaking = new Map<string, string>();
  private generation = 0;
  private captureGeneration = 0;
  private disposed = false;
  private disconnecting: Promise<void> | null = null;
  private leaving: Promise<void> | null = null;
  private connecting: Promise<void> | null = null;
  private opening: Promise<void> | null = null;
  private microphoneClosing: Promise<void> | null = null;
  private credentialsAbort: AbortController | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private readonly accumulator = new VoiceStatsAccumulator();
  private stats: VoiceStatsSample = { ...emptyVoiceStats };
  private statsPending = false;
  private lastContextTime = 0;
  private lastContextAdvanceAt = 0;
  private lastContextSampleAt = 0;
  private clockStalled = false;
  private pttOwner: PushToTalkSource | "legacy" | null = null;
  private pttTurn = 0;
  private pttTail: ReturnType<typeof setTimeout> | null = null;
  private microphoneMutation: Promise<void> = Promise.resolve();
  private lastEmission = "";

  constructor(private readonly options: VoiceSessionOptions) {
    this.settings = normalizeVoiceSettings(options.settings);
    this.members = options.members;
    this.tabs = new VoiceTabCoordinator(options.accountId, async () => {
      await this.leaveTransport();
      this.patch({
        connection: "other-tab",
        error: "语音已交给另一标签页；影片播放不受影响",
      });
    });
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("keyup", this.onKeyUp, captureRelease);
    window.addEventListener(
      "pointerup",
      this.onPointerReleased,
      captureRelease,
    );
    window.addEventListener("pointercancel", this.cancelPress, captureRelease);
    window.addEventListener(
      "lostpointercapture",
      this.onLostCapture,
      captureRelease,
    );
    navigator.mediaDevices?.addEventListener?.(
      "devicechange",
      this.onDevicesChanged,
    );
    this.emit();
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  connect(): Promise<void> {
    return this.connectWithOwnership(false);
  }

  takeOverTab(): Promise<void> {
    return this.connectWithOwnership(true);
  }

  private connectWithOwnership(takeover: boolean): Promise<void> {
    if (
      this.disposed ||
      this.state.connection === "connected" ||
      this.state.connection === "reconnecting"
    )
      return Promise.resolve();
    if (this.connecting) return this.connecting;
    const work = this.startConnection(takeover);
    this.connecting = work;
    void work.finally(() => {
      if (this.connecting === work) this.connecting = null;
    });
    return work;
  }

  private async startConnection(takeover: boolean): Promise<void> {
    if (!this.tabs.supported) {
      this.patch({
        connection: "unsupported",
        error:
          "此浏览器缺少安全的标签页语音协调能力，请使用较新的浏览器；影片仍可播放",
      });
      return;
    }
    const generation = ++this.generation;
    this.patch({ connection: "connecting", error: null });
    const owned = await this.tabs.acquire(takeover);
    if (this.disposed || generation !== this.generation) {
      if (owned) this.tabs.release();
      return;
    }
    if (!owned) {
      this.patch({
        connection: "other-tab",
        error: "语音由另一标签页使用；可在此接管，或关闭原标签页后重试",
      });
      return;
    }
    const abort = new AbortController();
    this.credentialsAbort = abort;
    let createdRoom: Room | null = null;
    try {
      // Authentication/service availability is independent of local audio.
      // A denied or cancelled join must not create and close the device's
      // audio context while the unrelated programme video is already playing.
      const credentials = await this.options.getCredentials(abort.signal);
      if (
        this.disposed ||
        generation !== this.generation ||
        abort.signal.aborted
      )
        return;
      const AudioContextClass = window.AudioContext;
      if (!AudioContextClass)
        throw new Error("浏览器不支持增强语音音频引擎；影片播放不受影响");
      const context = new AudioContextClass({ latencyHint: "interactive" });
      const graph = new VoiceAudioGraph(
        context,
        this.settings.masterVolume,
        () => {
          if (!this.disposed && generation === this.generation) {
            this.patch({ output: "awaiting-gesture" });
          }
        },
        (sink) => {
          if (this.graph === graph) {
            this.patch({ sink });
            this.flushEntryCues();
          }
        },
      );
      this.graph = graph;
      void graph.setOutputDevice(this.settings.outputDeviceId ?? "");
      context.addEventListener("statechange", this.onContextStateChange);
      this.lastContextTime = context.currentTime;
      this.lastContextAdvanceAt = performance.now();
      this.lastContextSampleAt = this.lastContextAdvanceAt;
      this.clockStalled = false;
      // beforeunload can be cancelled, for instance during an upload.
      // This owner handles the real pagehide, including a synchronous mic stop.
      const room = new Room({
        disconnectOnPageLeave: false,
        webAudioMix: { audioContext: context },
      });
      createdRoom = room;
      // Retain before any await, so leave/close can cancel a slow connect.
      this.room = room;
      this.registerRoomEvents(room, generation);
      await room.connect(credentials.url, credentials.token, {
        autoSubscribe: true,
      });
      if (!this.isCurrent(room, generation)) {
        await room.disconnect();
        return;
      }
      this.patch({ connection: "connected", error: null });
      this.observeChannel();
      this.startSampling();
      this.refreshParticipants();
      // It may be allowed already. Failure means a gesture is needed, not an RTC failure.
      void this.enableAudio();
    } catch (error) {
      if (generation !== this.generation || this.disposed) return;
      await this.leaveTransport();
      this.tabs.release();
      this.patch({
        connection: "error",
        error:
          error instanceof ApiError && error.status === 429
            ? "连接过于频繁，请稍后重试"
            : error instanceof ApiError && error.status === 503
              ? "语音服务暂时不可用，稍后可重连"
              : "语音连接失败，请重试；不会影响影片，也没有开启麦克风",
      });
    } finally {
      if (this.credentialsAbort === abort) this.credentialsAbort = null;
      if (createdRoom && (this.disposed || generation !== this.generation)) {
        await createdRoom.disconnect().catch(() => undefined);
      }
    }
  }

  /** Call directly inside a user gesture; do not await another operation first. */
  async enableAudio(): Promise<void> {
    const graph = this.graph;
    const room = this.room;
    if (!graph || !room || this.disposed) return;
    const generation = this.generation;
    try {
      // Both operations are invoked synchronously before awaiting either one.
      const resume = graph.context.resume();
      const startAudio = room.startAudio();
      const playout = graph.resumePlayback();
      const results = await Promise.allSettled([resume, startAudio, playout]);
      if (!this.isCurrent(room, generation)) return;
      if (
        graph.context.state !== "running" ||
        results.some((result) => result.status === "rejected")
      ) {
        this.patch({
          output:
            this.state.output === "running"
              ? "interrupted"
              : "awaiting-gesture",
        });
      } else {
        // A running state alone is insufficient: the meter tick also observes clock progress.
        this.sampleLevels();
      }
    } catch {
      if (!this.isCurrent(room, generation)) return;
      this.patch({
        output:
          this.state.output === "running" ? "interrupted" : "awaiting-gesture",
      });
    }
  }

  retryOutputDevice(): Promise<void> {
    return (
      this.graph?.setOutputDevice(this.settings.outputDeviceId ?? "") ??
      Promise.resolve()
    );
  }

  updateMembers(members: readonly VoiceMember[]): void {
    this.members = members;
    this.flushEntryCues();
    this.applyRemoteVolumes();
    this.refreshParticipants();
  }

  // The grant lists all eligible accounts. Only announce actual SFU presence,
  // not the offline roster, route transitions, or switching programmes.
  private observeChannel(): void {
    if (!this.room || this.state.connection !== "connected") return;
    const { entryCues, accountId, channelId } = this.options;
    const online = new Set([accountId]);
    for (const remote of this.room.remoteParticipants.values()) {
      const member = memberForIdentity(remote.identity, this.members);
      if (member) online.add(member.id);
    }
    entryCues?.observe(
      channelId,
      accountId,
      this.members.filter((m) => online.has(m.id)),
      this.options.cuesEnabled?.() !== false && this.settings.masterVolume > 0,
    );
    this.flushEntryCues();
  }

  private flushEntryCues(): void {
    const { entryCues, cuesEnabled } = this.options;
    if (!entryCues || this.disposed) return;
    if (cuesEnabled?.() === false || !this.settings.masterVolume) {
      entryCues.drain();
      this.graph?.clearCues();
      return;
    }
    if (
      !this.graph ||
      this.graph.context.state !== "running" ||
      this.state.sink === "switching" ||
      this.state.connection !== "connected"
    )
      return;
    const count = entryCues.drain();
    for (let i = 0; i < count; i++) this.graph.playCue("entry");
  }

  updateSettings(settings: VoiceSettings): void {
    const next = normalizeVoiceSettings(settings);
    const inputChanged = next.inputDeviceId !== this.settings.inputDeviceId;
    const outputChanged = next.outputDeviceId !== this.settings.outputDeviceId;
    const captureChanged =
      inputChanged ||
      next.mode !== this.settings.mode ||
      (noiseLevelFor(next) === 0) !== (noiseLevelFor(this.settings) === 0);
    this.settings = next;
    if (inputChanged) this.patch({ activeInputDeviceId: "" });
    if (outputChanged) void this.retryOutputDevice();
    this.graph?.setMasterVolume(next.masterVolume);
    this.flushEntryCues();
    this.applyRemoteVolumes();
    if (captureChanged && (this.capture || this.opening)) {
      // Device/mode changes are privacy-sensitive: do not silently recapture on a passive update.
      void this.closeMicrophone();
      this.patch({
        microphoneError: "输入设备或音质模式已更新，请重新开启麦克风",
      });
    } else if (this.capture) {
      // Latch an exact selection's mute for this anonymous capture. Restoring
      // a saved hardware gain must not reopen the anonymous sending gate.
      if (!this.capture.deviceId && this.inputIssue(""))
        this.setTemporaryGain(0);
      else
        this.capture.processor.setVolume(this.inputGain(this.capture.deviceId));
      this.capture.processor.setNoiseLevel(noiseLevelFor(next));
    }
  }

  // While publishing, the UI may still refer to the previous device, or to
  // none. In particular, never replace a hardware-specific mute with its 100% fallback.
  setTemporaryGain(value: number): boolean {
    const capture = this.capture;
    if (
      !capture ||
      capture.deviceId ||
      !Number.isFinite(value) ||
      (value > 0 && this.inputIssue("")) ||
      !["armed", "transmitting"].includes(this.state.microphone)
    )
      return false;
    const temporaryMicGain = Math.round(Math.max(0, Math.min(200, value)));
    capture.processor.setVolume(temporaryMicGain);
    this.patch({ temporaryMicGain });
    return true;
  }

  /** A source change must not turn a muted input into a live one. */
  isInputSilenced(): boolean {
    return Boolean(this.capture && this.inputGain(this.capture.deviceId) === 0);
  }

  /** A settings edit is not a request to recover a failed or suspended sender. */
  canRecaptureOnSourceChange(): boolean {
    return (
      !this.disposed &&
      document.visibilityState === "visible" &&
      this.state.connection === "connected" &&
      !this.capture?.republishing &&
      !this.state.microphoneIssue &&
      !this.currentMicrophoneIssue()
    );
  }

  applyNoiseNow(): void {
    const capture = this.capture;
    if (
      !capture ||
      this.disposed ||
      capture.pushToTalk ||
      this.currentMicrophoneIssue() ||
      this.state.connection !== "connected" ||
      this.state.microphone !== "transmitting" ||
      this.state.noiseState !== "waiting" ||
      this.sourceChanged(capture)
    )
      return;
    capture.processor.applyDuringPause();
  }

  private inputGain(deviceId: string): number {
    if (!deviceId)
      return this.capture?.deviceId === ""
        ? (this.state.temporaryMicGain ?? 100)
        : 100;
    return (
      this.options.resolveMicrophoneGain?.(deviceId) ??
      this.settings.microphoneGain
    );
  }

  private sourceChanged(capture: MicrophoneCapture): boolean {
    const actual = capture.raw.getSettings();
    const concrete = concreteInputDeviceId(actual);
    if (concrete && capture.deviceId) return concrete !== capture.deviceId;
    // A newly reported mismatch always stops capture. An exact-selection mute
    // is safe only once latched at zero, never during initial publication.
    if (
      !capture.deviceId &&
      ((this.state.temporaryMicGain !== 0 && this.inputIssue("")) ||
        (concrete && this.inputIssue(concrete)))
    )
      return true;
    return !!(
      actual.groupId &&
      capture.groupId &&
      actual.groupId !== capture.groupId
    );
  }

  private inputIssue(deviceId: string) {
    return inputSelectionIssue(this.settings.inputDeviceId, deviceId, (id) =>
      this.inputGain(id),
    );
  }

  private startSending(capture: MicrophoneCapture): boolean {
    if (this.sourceChanged(capture)) {
      this.onInputEnded();
      return false;
    }
    // Permissions, publishing and SDK unmute can all outlive a gain update.
    capture.processor.setVolume(this.inputGain(capture.deviceId));
    capture.processor.setSending(true);
    return true;
  }

  openMicrophone(
    pushToTalk = false,
    notify = false,
    allowRestore?: () => boolean,
  ): Promise<void> {
    if (
      this.disposed ||
      this.state.connection !== "connected" ||
      !this.room ||
      !this.graph
    )
      return Promise.resolve();
    if (this.opening) return this.opening;
    if (this.capture) return Promise.resolve();
    void this.enableAudio();
    const generation = ++this.captureGeneration;
    this.pttOwner = null;
    this.patch({ microphone: "requesting", microphoneError: null });
    const work = this.captureAndPublish(
      this.room,
      this.graph,
      generation,
      pushToTalk,
      allowRestore,
    );
    this.opening = work;
    void work.finally(() => {
      if (this.opening !== work) return;
      this.opening = null;
      if (
        notify &&
        this.capture &&
        this.state.connection === "connected" &&
        this.options.cuesEnabled?.() !== false
      )
        this.graph?.playCue("open");
    });
    return work;
  }

  private async captureAndPublish(
    room: Room,
    graph: VoiceAudioGraph,
    generation: number,
    pushToTalk: boolean,
    allowRestore?: () => boolean,
  ): Promise<void> {
    let stream: MediaStream | null = null;
    let local: LocalAudioTrack | null = null;
    let processor: MicrophoneGainProcessor | null = null;
    const settings = { ...this.settings };
    let constraints = captureConstraints(settings);
    try {
      // A stopped raw track is not yet an unpublished SDK sender. Never let a
      // new capture/publish reuse that sender while its teardown is in flight.
      if (this.microphoneClosing) await this.microphoneClosing;
      if (!this.captureIsCurrent(room, generation)) return;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: constraints,
          video: false,
        });
      } catch (error) {
        if (
          !isRelaxableCaptureError(error) ||
          !this.captureIsCurrent(room, generation)
        )
          throw error;
        constraints = captureConstraints(settings, true);
        stream = await navigator.mediaDevices.getUserMedia({
          audio: constraints,
          video: false,
        });
      }
      if (!this.captureIsCurrent(room, generation)) return;
      const raw = stream.getAudioTracks()[0];
      if (!raw) throw new Error("没有可用麦克风音轨");
      // Device enumeration and processor setup may stall in a background tab.
      // Exit must be able to stop the physical device before either completes.
      this.preparingInput = raw;
      raw.addEventListener("ended", this.onInputEnded);
      if (raw.readyState === "ended") throw new Error("麦克风已被系统中断");
      const actual = raw.getSettings();
      const groupId = actual.groupId ?? "";
      let actualDeviceId = concreteInputDeviceId(actual);
      if (!actualDeviceId && actual.groupId) {
        const devices = await enumerateVoiceDevices();
        if (!this.captureIsCurrent(room, generation)) return;
        if (devices) actualDeviceId = concreteInputDeviceId(actual, devices);
      }
      const issue = this.inputIssue(actualDeviceId);
      if (issue) {
        raw.removeEventListener("ended", this.onInputEnded);
        this.preparingInput = null;
        this.patch({ microphone: "error", microphoneError: issue });
        return;
      }
      const channels = captureChannels(actual);
      processor = new MicrophoneGainProcessor(
        this.inputGain(actualDeviceId),
        channels.channels,
        noiseLevelFor(this.settings),
        (noiseState) => {
          if (this.captureIsCurrent(room, generation))
            this.patch({ noiseState });
        },
      );
      local = new LocalAudioTrack(raw, constraints, true, graph.context);
      local.source = Track.Source.Microphone;
      await local.setProcessor(processor);
      if (!this.captureIsCurrent(room, generation)) return;
      processor.setNoiseLevel(noiseLevelFor(this.settings));
      const capture: MicrophoneCapture = {
        raw,
        deviceId: actualDeviceId,
        groupId,
        local,
        processor,
        room,
        pushToTalk,
        republishing: false,
      };
      this.capture = capture;
      this.preparingInput = null;
      raw.addEventListener("mute", this.onInputStatusChange);
      raw.addEventListener("unmute", this.onInputStatusChange);
      // Publish with a closed gate. Permission/publish races must never leak a first frame.
      await local.mute();
      if (!this.captureIsCurrent(room, generation)) return;
      await room.localParticipant.publishTrack(
        sdkTrack(local),
        voicePublishOptions(settings.mode, channels.channels),
      );
      if (!this.captureIsCurrent(room, generation) || this.capture !== capture)
        return;
      // Publication succeeded. From here closeMicrophone owns teardown, even
      // if cancellation or an SDK failure happens during unmute.
      stream = null;
      local = null;
      processor = null;
      // SDK unmute may still be pending when the tab is hidden or the seat
      // changes. Stay cancellable, with both gates closed, until it resolves.
      if (!pushToTalk) {
        await capture.local.unmute();
        if (
          !this.captureIsCurrent(room, generation) ||
          this.capture !== capture
        )
          return;
      }
      if (allowRestore && !allowRestore()) {
        await this.closeMicrophone();
        return;
      }
      if (!pushToTalk && !this.startSending(capture)) return;
      if (pushToTalk && this.sourceChanged(capture)) {
        this.onInputEnded();
        return;
      }
      this.patch({
        microphone: pushToTalk ? "armed" : "transmitting",
        captureChannels: channels.channels,
        captureChannelsConfirmed: channels.confirmed,
        activeInputDeviceId: actualDeviceId,
      });
    } catch (error) {
      if (!this.captureIsCurrent(room, generation)) return;
      const closing = this.closeMicrophone();
      this.patch({
        microphone: "error",
        noiseState: "off",
        microphoneError: isPermissionError(error)
          ? "麦克风权限未授予，仍可收听语音和影片；允许权限后再开麦"
          : "麦克风采集或发布失败，请检查输入设备后重试；收听不受影响",
      });
      await closing;
    } finally {
      if (local) {
        await room.localParticipant
          .unpublishTrack(sdkTrack(local))
          .catch(() => undefined);
        local.stop();
      }
      if (processor) await processor.destroy();
      stream?.getTracks().forEach((track) => track.stop());
    }
  }

  /** A full reconnect may succeed even when the SDK's track republish failed. */
  private async checkMicrophonePublication(
    capture: MicrophoneCapture,
  ): Promise<void> {
    const { room, local, raw, processor, pushToTalk } = capture;
    const participant = room.localParticipant;
    const current = () =>
      this.capture === capture && this.room === room && !this.disposed;
    const published = () =>
      [...participant.audioTrackPublications.values()].some(
        (publication) => publication.track === sdkTrack(local),
      );
    const usable = () =>
      participant.permissions?.canPublish === true &&
      raw.readyState === "live" &&
      processor.processedTrack?.readyState === "live" &&
      (pushToTalk || (raw.enabled && !local.isMuted));
    try {
      if (this.opening) await this.opening;
      if (!current() || this.state.connection !== "connected") return;
      if (!usable()) throw new Error("Microphone unavailable");
      if (published()) return;
      // No new permission or capture. Close the audio gate before negotiation
      // and never compete with a different sender or undo a forced mute.
      processor.setSending(false);
      if (pushToTalk) await this.microphoneMutation;
      if (!current() || this.state.connection !== "connected") return;
      if (
        !usable() ||
        participant.audioTrackPublications.size ||
        (pushToTalk && !local.isMuted)
      )
        throw new Error("Microphone cannot be republished");
      await participant.publishTrack(
        sdkTrack(local),
        voicePublishOptions(
          this.settings.mode,
          this.state.captureChannels ?? 1,
        ),
      );
      if (!current()) {
        await participant
          .unpublishTrack(sdkTrack(local))
          .catch(() => undefined);
        return;
      }
      if (!usable() || !published())
        throw new Error("Microphone publication lost");
      if (!pushToTalk) this.startSending(capture);
    } catch {
      if (!current()) return;
      void this.closeMicrophone();
      this.patch({
        microphoneError: "语音重连后麦克风未恢复，已停止采集，请重新开启",
      });
    } finally {
      capture.republishing = false;
      if (current()) this.refreshParticipants();
    }
  }

  setPushToTalkPressed(
    pressed: boolean,
    regularRelease = false,
    source?: PushToTalkSource,
  ): boolean {
    const capture = this.capture;
    if (!capture?.pushToTalk || this.disposed) return false;
    if (pressed) {
      if (
        this.pttOwner !== null ||
        this.currentMicrophoneIssue() ||
        this.state.connection !== "connected" ||
        this.state.microphone !== "armed" ||
        document.visibilityState !== "visible"
      )
        return false;
    } else if (regularRelease || source !== undefined) {
      // A button losing focus/capture may only cancel its own gesture. An
      // unscoped hard stop (window blur, reconnect, etc.) also cuts the tail.
      if (this.pttOwner !== "legacy" && this.pttOwner !== source) return false;
    } else if (this.pttOwner === null && this.pttTail === null) return false;
    if (this.pttTail !== null) {
      clearTimeout(this.pttTail);
      this.pttTail = null;
      capture.processor.setSending(false);
    }
    const turn = ++this.pttTurn;
    this.pttOwner = pressed ? (source ?? "legacy") : null;
    if (!pressed) {
      // Only an actual keyup/pointerup may finish buffered samples. Loss of
      // focus, cancellation, reconnection and explicit mute always cut both gates.
      const finish =
        regularRelease &&
        this.state.microphone === "transmitting" &&
        this.state.connection === "connected" &&
        document.visibilityState === "visible";
      const tail = finish ? capture.processor.finishPushToTalk() : 0;
      if (!finish) capture.processor.setSending(false);
      this.updateSpeakers();
      this.patch({ microphone: "armed" });
      if (tail > 0) {
        this.pttTail = setTimeout(() => {
          if (
            this.pttTurn !== turn ||
            this.capture !== capture ||
            this.disposed
          )
            return;
          this.pttTail = null;
          capture.processor.setSending(false);
          this.syncPushToTalk(capture, turn);
        }, tail);
        return true;
      }
    }
    this.syncPushToTalk(capture, turn);
    return true;
  }

  private syncPushToTalk(capture: MicrophoneCapture, turn: number) {
    const generation = this.captureGeneration;
    this.microphoneMutation = this.microphoneMutation
      .catch(() => undefined)
      .then(async () => {
        if (
          this.capture !== capture ||
          generation !== this.captureGeneration ||
          turn !== this.pttTurn
        )
          return;
        if (this.pttOwner === null) {
          capture.processor.setSending(false);
          await capture.local.mute();
        } else {
          await capture.local.unmute();
          if (
            this.capture === capture &&
            generation === this.captureGeneration &&
            this.pttTurn === turn &&
            this.pttOwner !== null
          ) {
            if (this.startSending(capture))
              this.patch({ microphone: "transmitting" });
          } else {
            capture.processor.setSending(false);
            await capture.local.mute();
          }
        }
      })
      .catch(() => {
        if (this.capture === capture) {
          void this.closeMicrophone();
          this.patch({ microphoneError: "按键说话已安全关闭，请重新开启" });
        }
      });
  }

  async closeMicrophone(notify = false): Promise<void> {
    const announce =
      notify &&
      !this.opening &&
      this.state.connection === "connected" &&
      this.options.cuesEnabled?.() !== false;
    ++this.captureGeneration;
    // A dismissed permission prompt may never settle. Detach only its intent:
    // late tracks still fail the generation check and get stopped in finally.
    this.opening = null;
    this.pttOwner = null;
    ++this.pttTurn;
    if (this.pttTail !== null) clearTimeout(this.pttTail);
    this.pttTail = null;
    this.preparingInput?.removeEventListener("ended", this.onInputEnded);
    this.preparingInput?.stop();
    this.preparingInput = null;
    const capture = this.capture;
    this.capture = null;
    this.updateSpeakers();
    this.patch({
      microphone: "off",
      inputLevel: 0,
      inputOverloaded: false,
      captureChannels: null,
      noiseState: "off",
      captureChannelsConfirmed: false,
      temporaryMicGain: 100,
    });
    if (capture) {
      capture.processor.setSending(false);
      capture.raw.removeEventListener("ended", this.onInputEnded);
      capture.raw.removeEventListener("mute", this.onInputStatusChange);
      capture.raw.removeEventListener("unmute", this.onInputStatusChange);
      // Stop the actual device synchronously; do not wait for network acknowledgement.
      capture.raw.stop();
      capture.local.stop();
      if (announce) this.graph?.playCue("close");
      const previous = this.microphoneClosing;
      const cleanup = (async () => {
        if (previous) await previous;
        await capture.processor.destroy();
        await capture.room.localParticipant
          .unpublishTrack(sdkTrack(capture.local))
          .catch(() => undefined);
      })();
      this.microphoneClosing = cleanup;
      const clear = () => {
        if (this.microphoneClosing === cleanup) this.microphoneClosing = null;
      };
      void cleanup.then(clear, clear);
    }
    await this.microphoneClosing;
  }

  disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this.disconnecting = new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    this.disposed = true;
    // Register the completion promise before cleanup emits state to a consumer.
    // Repeated dispose/unmount calls must wait for the same lock/context release.
    void this.finishDisconnect().then(resolve, reject);
    return this.disconnecting;
  }

  private async finishDisconnect(): Promise<void> {
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("focus", this.onFocus);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("keyup", this.onKeyUp, captureRelease);
    window.removeEventListener(
      "pointerup",
      this.onPointerReleased,
      captureRelease,
    );
    window.removeEventListener(
      "pointercancel",
      this.cancelPress,
      captureRelease,
    );
    window.removeEventListener(
      "lostpointercapture",
      this.onLostCapture,
      captureRelease,
    );
    navigator.mediaDevices?.removeEventListener?.(
      "devicechange",
      this.onDevicesChanged,
    );
    await this.leaveTransport();
    await this.tabs.dispose();
    this.patch({ connection: "closed", error: null });
  }

  getDiagnostics(): VoiceDiagnostics {
    return {
      version: 1,
      connection: this.state.connection,
      output: this.state.output,
      microphone: this.state.microphone,
      mode: this.settings.mode,
      targetBitrateKbps: 96,
      captureChannels: this.state.captureChannels,
      captureChannelsConfirmed: this.state.captureChannelsConfirmed,
      contextState: this.graph?.context.state ?? "closed",
      inputLevel: this.state.inputLevel,
      inputOverloaded: this.state.inputOverloaded,
      outputOverloaded: this.state.outputOverloaded,
      receivedTrackCount: this.remotes.size,
      ...this.stats,
    };
  }

  private registerRoomEvents(room: Room, generation: number): void {
    const current = () => this.isCurrent(room, generation);
    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (!current() || track.kind !== Track.Kind.Audio) return;
      this.remotes.set(publication.trackSid, {
        track: track as RemoteAudioTrack,
        identity: participant.identity,
        publication,
      });
      this.graph?.addTrack(
        publication.trackSid,
        track.mediaStreamTrack,
        this.remoteVolume(participant.identity),
      );
      this.refreshParticipants();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      if (!current() || this.remotes.get(publication.trackSid)?.track !== track)
        return;
      this.graph?.removeTrack(publication.trackSid);
      this.remotes.delete(publication.trackSid);
      this.refreshParticipants();
    });
    const refresh = () => {
      if (current()) this.refreshParticipants();
    };
    room.on(RoomEvent.ParticipantConnected, () => {
      if (!current()) return;
      this.observeChannel();
      this.refreshParticipants();
    });
    room.on(RoomEvent.ConnectionQualityChanged, refresh);
    room.on(RoomEvent.TrackPublished, refresh);
    room.on(RoomEvent.TrackUnpublished, refresh);
    room.on(RoomEvent.LocalTrackPublished, refresh);
    room.on(RoomEvent.LocalTrackUnpublished, refresh);
    room.on(RoomEvent.TrackMuted, refresh);
    room.on(RoomEvent.TrackUnmuted, refresh);
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (!current()) return;
      this.observeChannel();
      for (const [id, remote] of this.remotes) {
        if (remote.identity === participant.identity) {
          this.graph?.removeTrack(id);
          this.remotes.delete(id);
        }
      }
      this.refreshParticipants();
    });
    room.on(RoomEvent.ActiveSpeakersChanged, (participants) => {
      if (!current()) return;
      this.refreshParticipants(
        undefined,
        participants.map((participant) => participant.identity),
      );
    });
    const reconnecting = () => {
      if (!current()) return;
      // LiveKit owns republishing this user-provided track on the same Room.
      // Only a terminal disconnect or explicit release ends capture.
      this.setPushToTalkPressed(false);
      this.patch({ connection: "reconnecting" });
      this.refreshParticipants();
    };
    room.on(RoomEvent.Reconnecting, reconnecting);
    room.on(RoomEvent.SignalReconnecting, reconnecting);
    room.on(RoomEvent.Reconnected, () => {
      if (!current()) return;
      // Publish recovery and connectivity atomically, even if the first
      // publish or SDK unmute is still pending. Duplicate events share it.
      const capture = this.capture;
      const verify = capture && !capture.republishing;
      if (verify) capture.republishing = true;
      this.patch({ connection: "connected" });
      this.observeChannel();
      this.refreshParticipants();
      if (verify) void this.checkMicrophonePublication(capture);
      this.applyRemoteVolumes();
      void this.enableAudio();
    });
    room.on(RoomEvent.Disconnected, (reason) => {
      if (!current()) return;
      if (
        reason !== undefined &&
        (reason === DisconnectReason.PARTICIPANT_REMOVED ||
          reason === DisconnectReason.DUPLICATE_IDENTITY)
      ) {
        this.options.onRemoved?.();
        if (this.disposed) return;
      }
      // Explicit retry only. An old tab/device must not automatically fight a takeover.
      void this.leaveTransport().then(() => {
        this.tabs.release();
        if (!this.disposed)
          this.patch({
            connection: "error",
            error: "语音连接已结束，可重试连接；麦克风已关闭",
          });
      });
    });
  }

  private remoteVolume(identity: string): number {
    const member = memberForIdentity(identity, this.members);
    // Never play an unrecognised participant at default volume while membership catches up.
    if (!member) return 0;
    const key = member.accountId ?? `member:${member.id}`;
    return this.settings.participantVolumes[key] ?? 100;
  }

  private applyRemoteVolumes(): void {
    for (const [id, remote] of this.remotes)
      this.graph?.setTrackVolume(id, this.remoteVolume(remote.identity));
  }

  // Check the actual paths, not meter silence, speaker activity, or whether
  // the listener's output device is available. None of those gates capture.
  private currentMicrophoneIssue(): VoiceMicrophoneIssue | null {
    const capture = this.capture;
    if (
      !capture ||
      (this.state.microphone !== "armed" &&
        this.state.microphone !== "transmitting")
    )
      return null;
    if (this.state.connection === "reconnecting" || capture.republishing)
      return "recovering";
    const { raw, processor, local, room } = capture;
    const processed = processor.processedTrack;
    if (
      this.graph?.context.state !== "running" ||
      this.clockStalled ||
      raw.readyState !== "live" ||
      raw.muted ||
      processed?.readyState !== "live" ||
      processed.muted
    )
      return "interrupted";
    const participant = room.localParticipant;
    const publications = participant.audioTrackPublications;
    const publication =
      publications &&
      [...publications.values()].find(
        (entry) => entry.track === sdkTrack(local),
      );
    if (
      participant.permissions?.canPublish === false ||
      (publications && !publication)
    )
      return "unpublished";
    // LiveKit may still have the track published while device-mute recovery
    // has paused its upstream. Let the SDK resume it; never unmute here.
    if (local.isUpstreamPaused || publication?.isUpstreamPaused)
      return "recovering";
    // PTT deliberately disables the track while armed, including while an
    // unmute is pending. Do not turn normal standby into a blocked button.
    if (
      this.state.microphone === "transmitting" &&
      (local.isMuted ||
        publication?.isMuted ||
        !raw.enabled ||
        !processed.enabled)
    )
      return "unpublished";
    return null;
  }

  // A final empty speaker report is not guaranteed on mute, unsubscribe or leave.
  // Only a fresh speaker report can add somebody; lifecycle events can only prune.
  private updateSpeakers(
    identities: Iterable<string> = this.speaking.values(),
  ): void {
    const next = new Map<string, string>();
    if (this.room && this.state.connection !== "reconnecting") {
      for (const identity of identities) {
        const member = memberForIdentity(identity, this.members);
        if (!member) continue;
        if (member.accountId === this.options.accountId) {
          if (
            !this.capture ||
            this.state.microphone !== "transmitting" ||
            (this.capture.pushToTalk && this.pttOwner === null) ||
            this.currentMicrophoneIssue()
          )
            continue;
        } else if (
          ![...this.remotes.values()].some(
            (remote) =>
              remote.identity === identity &&
              !remote.publication.isMuted &&
              remote.track.mediaStreamTrack.readyState === "live",
          )
        )
          continue;
        next.set(member.id, identity);
      }
    }
    if (
      next.size === this.speaking.size &&
      [...next].every(([id, identity]) => this.speaking.get(id) === identity)
    )
      return;
    this.speaking = next;
    this.options.onSpeakers?.([...next.keys()]);
  }

  private refreshParticipants(
    levels?: ReadonlyMap<string, number>,
    reportedSpeakers?: readonly string[],
  ): void {
    if (
      (this.pttOwner !== null || this.pttTail !== null) &&
      this.currentMicrophoneIssue()
    )
      this.cancelPress();
    // The existing meter tick can also observe a track ending before unsubscribe.
    if (reportedSpeakers || this.speaking.size)
      this.updateSpeakers(reportedSpeakers);
    const local =
      this.state.connection === "connected"
        ? this.room?.localParticipant
        : null;
    const participants = this.members
      .filter((member) => member.accountId !== this.options.accountId)
      .map((member) => {
        const remoteParticipant = [
          ...(this.room?.remoteParticipants.values() ?? []),
        ].find(
          (participant) =>
            memberForIdentity(participant.identity, this.members)?.id ===
            member.id,
        );
        const tracks = [...this.remotes].filter(
          ([, remote]) =>
            memberForIdentity(remote.identity, this.members)?.id === member.id,
        );
        return {
          memberId: member.id,
          accountId: member.accountId,
          nickname: member.nickname,
          connected: Boolean(remoteParticipant),
          connectionQuality: local
            ? (remoteParticipant?.connectionQuality ?? null)
            : null,
          microphoneEnabled: Boolean(
            local && remoteParticipant?.isMicrophoneEnabled,
          ),
          subscribed: tracks.length > 0,
          muted: this.remoteMuted(remoteParticipant),
          speaking: this.speaking.has(member.id),
          level:
            Math.round(
              Math.max(0, ...tracks.map(([id]) => levels?.get(id) ?? 0)) * 100,
            ) / 100,
        };
      });
    this.patch({
      participants,
      localConnectionQuality: local?.connectionQuality ?? null,
    });
  }

  private remoteMuted(participant: RemoteParticipant | undefined): boolean {
    if (!participant) return true;
    const publications = [...participant.audioTrackPublications.values()];
    return (
      publications.length === 0 ||
      publications.every((publication) => publication.isMuted)
    );
  }

  private startSampling(): void {
    if (this.meterTimer) clearInterval(this.meterTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.meterTimer = setInterval(() => {
      if (document.visibilityState === "visible") this.sampleLevels();
    }, 100);
    this.statsTimer = setInterval(() => {
      if (document.visibilityState === "visible") void this.sampleStats();
    }, 2_000);
    this.sampleLevels();
  }

  private sampleLevels(): void {
    const graph = this.graph;
    if (!graph || this.disposed) return;
    const time = graph.context.currentTime;
    const now = performance.now();
    const running = graph.context.state === "running";
    const advanced = running && time > this.lastContextTime;
    // The mic shares the render clock, not speaker routing or decoder
    // permissions. A gap in observation is not evidence of a frozen clock.
    if (
      advanced ||
      !running ||
      document.visibilityState !== "visible" ||
      now - this.lastContextSampleAt > 400
    ) {
      this.lastContextAdvanceAt = now;
      if (advanced) this.clockStalled = false;
    } else if (now - this.lastContextAdvanceAt > 600) {
      this.clockStalled = true;
    }
    this.lastContextSampleAt = now;
    if (graph.playbackBlocked) {
      this.state = { ...this.state, output: "awaiting-gesture" };
    } else if (advanced) {
      this.state = { ...this.state, output: "running" };
    } else if (
      this.state.output === "running" &&
      (this.clockStalled || !running)
    ) {
      this.state = { ...this.state, output: "interrupted" };
    }
    this.lastContextTime = time;
    const output = graph.readLevels();
    const input = this.capture?.processor.readLevel() ?? {
      level: 0,
      overloaded: false,
    };
    this.state = {
      ...this.state,
      inputLevel: Math.round(input.level * 100) / 100,
      inputOverloaded: input.overloaded,
      outputOverloaded: output.overloaded,
    };
    this.refreshParticipants(output.tracks);
  }

  private async sampleStats(): Promise<void> {
    if (this.statsPending || !this.room) return;
    this.statsPending = true;
    const generation = this.generation;
    try {
      const tracks = [...this.remotes].map(([key, remote]) => ({
        key,
        track: remote.track,
      }));
      const reports = await Promise.all(
        tracks.map(async ({ key, track }) => ({
          key,
          report: await track.getRTCStatsReport().catch(() => undefined),
        })),
      );
      const localReport = await this.capture?.local
        .getRTCStatsReport()
        .catch(() => undefined);
      if (localReport) reports.push({ key: "local", report: localReport });
      if (generation !== this.generation || this.disposed) return;
      this.stats = this.accumulator.sample(
        reports.filter(
          (item): item is { key: string; report: RTCStatsReport } =>
            Boolean(item.report),
        ),
        Date.now(),
      );
    } catch {
      // Stats are optional observations, never a reason to interrupt audio or create rejection loops.
      if (generation === this.generation) this.stats = { ...emptyVoiceStats };
    } finally {
      this.statsPending = false;
    }
  }

  private leaveTransport(): Promise<void> {
    if (this.leaving) return this.leaving;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const work = new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    this.leaving = work;
    void this.finishLeavingTransport().then(
      () => {
        if (this.leaving === work) this.leaving = null;
        resolve();
      },
      (error: unknown) => {
        if (this.leaving === work) this.leaving = null;
        reject(error);
      },
    );
    return work;
  }

  private async finishLeavingTransport(): Promise<void> {
    ++this.generation;
    this.credentialsAbort?.abort();
    this.credentialsAbort = null;
    if (this.meterTimer) clearInterval(this.meterTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.meterTimer = null;
    this.statsTimer = null;
    const room = this.room;
    const graph = this.graph;
    graph?.silenceOutput();
    this.room = null;
    this.graph = null;
    this.refreshParticipants();
    graph?.context.removeEventListener(
      "statechange",
      this.onContextStateChange,
    );
    await this.closeMicrophone();
    room?.removeAllListeners();
    await room?.disconnect().catch(() => undefined);
    await graph?.destroy().catch(() => undefined);
    this.remotes.clear();
    this.accumulator.reset();
    this.stats = { ...emptyVoiceStats };
    this.patch({
      participants: [],
      output: "awaiting-gesture",
      sink: "default",
      outputOverloaded: false,
    });
  }

  private isCurrent(room: Room, generation: number): boolean {
    return (
      !this.disposed && this.room === room && this.generation === generation
    );
  }

  private captureIsCurrent(room: Room, generation: number): boolean {
    return (
      !this.disposed &&
      this.room === room &&
      this.captureGeneration === generation &&
      (this.state.connection === "connected" ||
        this.state.connection === "reconnecting")
    );
  }

  private patch(change: Partial<VoiceSessionState>): void {
    this.state = { ...this.state, ...change };
    const issue = this.currentMicrophoneIssue();
    this.state.microphoneIssue = issue;
    this.state.localMicrophoneEnabled = Boolean(
      !issue &&
      this.state.connection === "connected" &&
      this.state.microphone === "transmitting" &&
      this.room?.localParticipant.isMicrophoneEnabled,
    );
    if (issue) {
      this.state.inputLevel = 0;
      this.state.inputOverloaded = false;
    }
    this.emit();
  }

  private emit(): void {
    const serialized = JSON.stringify(this.state);
    if (serialized === this.lastEmission) return;
    this.lastEmission = serialized;
    this.options.onState(this.state);
  }

  private readonly onContextStateChange = (): void => {
    const context = this.graph?.context;
    if (!context) return;
    if (context.state === "running") this.flushEntryCues();
    else {
      this.graph?.clearCues();
      this.cancelPress();
    }
    if (context.state === "closed") this.patch({ output: "failed" });
    else if (context.state !== "running")
      this.patch({
        output:
          this.state.output === "running" ? "interrupted" : "awaiting-gesture",
      });
    if (this.capture) this.refreshParticipants();
  };

  private readonly onVisibilityChange = (): void => {
    this.accumulator.reset();
    this.stats = { ...emptyVoiceStats };
    this.lastContextAdvanceAt = performance.now();
    if (document.visibilityState !== "visible") {
      this.setPushToTalkPressed(false);
      return;
    }
    if (this.deviceCheckPending) this.onDevicesChanged();
    if (this.state.connection === "connected") void this.enableAudio();
  };

  private readonly onBlur = (): void => {
    this.setPushToTalkPressed(false);
  };
  private readonly onFocus = (): void => {
    // A window can lose focus without changing document visibility.
    const context = this.graph?.context;
    if (
      context &&
      context.state !== "running" &&
      context.state !== "closed" &&
      document.visibilityState === "visible" &&
      this.state.connection === "connected"
    )
      void this.enableAudio();
  };
  private readonly onPageHide = (): void => {
    void this.disconnect();
  };
  private readonly onKeyUp = (event: KeyboardEvent): void => {
    const code = event.code || (event.key === " " ? "Space" : event.key);
    if (code === "Space" || code === "Enter" || code === "NumpadEnter")
      this.setPushToTalkPressed(false, true, code);
  };
  private readonly onPointerReleased = (event: PointerEvent): void => {
    this.setPushToTalkPressed(false, true, event.pointerId);
  };
  private readonly onLostCapture = (event: PointerEvent): void => {
    // Normal pointerup implicitly releases capture. Don't truncate its tail.
    if (this.pttOwner === event.pointerId) this.cancelPress();
  };
  private readonly cancelPress = (): void => {
    this.setPushToTalkPressed(false);
  };
  private readonly onInputStatusChange = (): void => {
    if (!this.capture) return;
    if (this.sourceChanged(this.capture)) this.onInputEnded();
    else this.refreshParticipants();
  };
  private readonly onInputEnded = (): void => {
    void this.closeMicrophone();
    this.patch({
      activeInputDeviceId: "",
      microphoneError: "麦克风已被系统中断，请检查输入设备后重新开启",
    });
  };
  private readonly onDevicesChanged = (): void => {
    // Device lists can be unavailable in a hidden document. A real track
    // termination is still handled immediately by the independent ended event.
    this.deviceCheckPending = document.visibilityState !== "visible";
    // Don't re-enumerate or infer removal from incomplete background lists.
    // A concrete change on the *live track* is different: the new hardware
    // must not inherit the old microphone's gain or permission to transmit.
    if (this.capture && this.sourceChanged(this.capture)) {
      this.onInputEnded();
      return;
    }
    if (this.deviceCheckPending) return;
    const capture = this.capture;
    const generation = this.captureGeneration;
    // Publishing can still be pending when permission reveals new device
    // labels. Use the capture's identity, not the not-yet-published UI state.
    if (!capture && this.state.microphone === "requesting") return;
    const deviceId = capture?.deviceId ?? this.state.activeInputDeviceId;
    if (!deviceId) return;
    void enumerateVoiceDevices()
      .then((devices) => {
        if (
          !devices ||
          this.disposed ||
          generation !== this.captureGeneration ||
          this.capture !== capture ||
          (capture === null && this.state.activeInputDeviceId !== deviceId)
        )
          return;
        if (document.visibilityState !== "visible") {
          this.deviceCheckPending = true;
          return;
        }
        const stillPresent = devices.some(
          (device) =>
            device.kind === "audioinput" && device.deviceId === deviceId,
        );
        // A system-default route can switch while both physical devices remain
        // connected. Stop rather than applying the old hardware's gain to it.
        const actualDeviceId = capture
          ? concreteInputDeviceId(capture.raw.getSettings(), devices)
          : deviceId;
        if (!stillPresent || actualDeviceId !== deviceId) this.onInputEnded();
      })
      .catch(() => undefined);
  };
}
