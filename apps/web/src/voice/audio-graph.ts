import type {
  AudioProcessorOptions,
  Track,
  TrackProcessor,
} from "livekit-client";
import { volumeGain } from "./policy.js";
import { connectStereoGuard } from "./stereo-guard.js";
import { SpeechLine } from "./speech-line.js";
import type { NoiseLevel, NoiseState } from "./types.js";
import { VoiceOutputDevice, type VoiceSinkState } from "./output-device.js";
import { LocalCuePlayer, type SoundCue } from "./sound-cues.js";

export {
  supportsVoiceOutputSelection,
  type VoiceSinkState,
} from "./output-device.js";

export const voiceCompressorSettings = {
  threshold: -6,
  knee: 6,
  ratio: 20,
  attack: 0.003,
  release: 0.15,
} as const;

export function configureVoiceCompressor(node: DynamicsCompressorNode): void {
  for (const key of Object.keys(voiceCompressorSettings) as Array<
    keyof typeof voiceCompressorSettings
  >) {
    node[key].value = voiceCompressorSettings[key];
  }
}

/** Zero is a gate operation, not a twenty-millisecond fade. */
export function setVoiceGain(
  parameter: AudioParam,
  value: number,
  time: number,
  immediate = false,
): void {
  if (immediate || value === 0) {
    parameter.cancelScheduledValues(time);
    parameter.setValueAtTime(value, time);
    return;
  }
  rampGain(parameter, value, time, 0.02);
}

// cancelAndHoldAtTime may leave an old automation point as the start of
// the next ramp. Anchor the current gain even after a long, steady call.
function rampGain(
  parameter: AudioParam,
  value: number,
  time: number,
  duration: number,
) {
  const current = parameter.value;
  if (typeof parameter.cancelAndHoldAtTime === "function")
    parameter.cancelAndHoldAtTime(time);
  else parameter.cancelScheduledValues(time);
  parameter.setValueAtTime(current, time);
  parameter.linearRampToValueAtTime(value, time + duration);
}

export function readVoiceLevel(analyser: AnalyserNode): {
  level: number;
  overloaded: boolean;
} {
  const samples = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample)) continue;
    sum += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  return {
    level: Math.min(1, Math.sqrt(sum / samples.length) * Math.SQRT2),
    overloaded: peak >= 0.98,
  };
}

function makeAnalyser(context: AudioContext): AnalyserNode {
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.5;
  return analyser;
}

interface RemotePath {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  shared: boolean;
  volume: number;
  analyser: AnalyserNode;
  playback: HTMLAudioElement;
  switchingSink: boolean;
  active: boolean;
  playbackBlocked: boolean;
  playbackAttempt: number;
}

/** The application owns this graph; LiveKit may use its context but must not close it. */
export class VoiceAudioGraph {
  readonly context: AudioContext;
  private readonly master: GainNode;
  private readonly cues: LocalCuePlayer;
  private readonly compressor: DynamicsCompressorNode;
  private sharedBus: GainNode | undefined;
  private releaseGuard: (() => void) | undefined;
  private readonly outputGate: GainNode;
  private readonly outputAnalyser: AnalyserNode;
  private readonly paths = new Map<string, RemotePath>();
  private disposed = false;
  private readonly outputDevice: VoiceOutputDevice;
  private masterMuted = false;
  private masterLevel = -1;

  constructor(
    context: AudioContext,
    masterVolume: number,
    private readonly onPlaybackBlocked?: () => void,
    onOutputDeviceState?: (state: VoiceSinkState) => void,
  ) {
    this.context = context;
    this.master = context.createGain();
    this.cues = new LocalCuePlayer(context, this.master);
    this.compressor = context.createDynamicsCompressor();
    configureVoiceCompressor(this.compressor);
    this.outputGate = context.createGain();
    this.outputAnalyser = makeAnalyser(context);
    this.outputDevice = new VoiceOutputDevice(context, (state) => {
      this.syncOutputGate();
      if (state === "selected" || state === "default") {
        for (const path of this.paths.values()) void this.syncBridgeSink(path);
      }
      onOutputDeviceState?.(state);
    });
    this.setMasterVolume(masterVolume, true);
    this.master.connect(this.compressor);
    this.compressor.connect(this.outputGate);
    this.outputGate.connect(this.outputAnalyser);
    this.outputAnalyser.connect(context.destination);
  }

  private musicBus() {
    if (this.sharedBus) return this.sharedBus;
    const bus = this.context.createGain();
    setVoiceGain(bus.gain, this.masterLevel, this.context.currentTime, true);
    // Apply headphone changes to both buses. Only speech and cues use the
    // voice compressor. Gate the sum at the selected sink exactly once.
    this.outputGate.disconnect();
    this.releaseGuard = connectStereoGuard(
      this.context,
      this.outputGate,
      this.outputAnalyser,
    );
    bus.connect(this.outputGate);
    this.sharedBus = bus;
    return bus;
  }

  addTrack(
    key: string,
    track: MediaStreamTrack,
    volume: number,
    shared = false,
  ): void {
    if (this.disposed) return;
    this.removeTrack(key);
    const stream = new MediaStream([track]);
    const source = this.context.createMediaStreamSource(stream);
    const bus = shared ? this.musicBus() : this.master;
    const gain = this.context.createGain();
    const analyser = makeAnalyser(this.context);
    // Restore before connecting: a saved mute must never emit a full-volume frame.
    setVoiceGain(
      gain.gain,
      volumeGain(volume, shared ? 200 : 500),
      this.context.currentTime,
      true,
    );
    source.connect(gain);
    gain.connect(analyser);
    analyser.connect(bus);
    // Chromium can receive RTP without advancing its remote audio decoder when
    // a stream only feeds Web Audio. See Chromium issues:
    // https://issues.chromium.org/issues/40094084
    // https://issues.chromium.org/issues/40504498
    // A permanently silent element starts playout; the graph above remains
    // the sole audible route. Never pass this element to LiveKit.attach()/startAudio().
    const playback = document.createElement("audio");
    playback.dataset.simplewatchVoice = "playout-bridge";
    playback.defaultMuted = true;
    playback.muted = true;
    playback.volume = 0;
    playback.autoplay = true;
    playback.hidden = true;
    playback.tabIndex = -1;
    playback.setAttribute("aria-hidden", "true");
    playback.setAttribute("playsinline", "");
    playback.srcObject = stream;
    document.body.append(playback);
    const path = {
      source,
      gain,
      shared,
      volume,
      analyser,
      playback,
      switchingSink: false,
      active: true,
      playbackBlocked: false,
      playbackAttempt: 0,
    };
    this.paths.set(key, path);
    void this.syncBridgeSink(path);
    void this.playBridge(path).catch(() => undefined);
  }

  // Chromium may use the element's route for echo cancellation even with
  // Web Audio output (crbug.com/40252911). Never wait on a silent bridge
  // before opening the real output gate or resuming in a user gesture.
  private async syncBridgeSink(path: RemotePath): Promise<void> {
    const target = this.outputDevice.confirmedSinkId;
    if (!path.active || path.switchingSink || target === null) return;
    const { playback } = path;
    try {
      if (
        typeof playback.setSinkId !== "function" ||
        playback.sinkId === target
      )
        return;
      path.switchingSink = true;
      await playback.setSinkId(target);
    } catch {
      // Element routing can be denied independently of the AudioContext.
      // Keep the bridge muted; do not change the user's audible route.
    } finally {
      path.switchingSink = false;
    }
    // Native switches cannot be cancelled. Collapse overlapping changes to
    // the latest confirmed route, including an explicit return to default.
    if (target !== this.outputDevice.confirmedSinkId)
      void this.syncBridgeSink(path);
  }

  /** Rebind the browser's local media sources after a route/clock change.
   * Do not call replaceTrack, change subscriptions, restart the microphone or
   * fetch fresh capture permission. Keep the volume, selected sink and gate. */
  async refreshShares(): Promise<boolean> {
    if (this.disposed || this.context.state === "closed") return false;
    const pending: Promise<boolean>[] = [];
    for (const path of this.paths.values()) {
      if (!path.shared || !path.active) continue;
      const track = path.source.mediaStream.getAudioTracks()[0];
      if (!track || track.readyState !== "live") continue;
      const stream = new MediaStream([track]);
      const source = this.context.createMediaStreamSource(stream);
      const previous = path.source;
      // Keep the muted playout bridge alive. Replacing srcObject would
      // interrupt the working decoder and can trigger a new autoplay gate.
      try {
        source.connect(path.gain);
        previous.disconnect();
      } catch {
        source.disconnect();
        return false;
      }
      path.source = source;
      pending.push(
        (path.playbackBlocked ? this.playBridge(path) : Promise.resolve()).then(
          () => path.active && path.source === source,
          () => false,
        ),
      );
    }
    if (!pending.length) return false;
    const results = await Promise.all(pending);
    return (
      !this.disposed &&
      results.every(Boolean) &&
      this.context.state === "running"
    );
  }

  /** Retry silent playout in the same user gesture as the shared context resume. */
  async resumePlayback(): Promise<void> {
    await Promise.all(
      [...this.paths.values()].map((path) => this.playBridge(path)),
    );
  }

  private async playBridge(path: RemotePath): Promise<void> {
    if (this.disposed || !path.active) return;
    path.playback.defaultMuted = true;
    path.playback.muted = true;
    path.playback.volume = 0;
    const attempt = ++path.playbackAttempt;
    try {
      await path.playback.play();
      if (attempt === path.playbackAttempt) path.playbackBlocked = false;
    } catch (error) {
      // A detached/replaced track may reject an earlier play promise during
      // teardown; that is not a new autoplay failure for the current session.
      if (!this.disposed && path.active && attempt === path.playbackAttempt) {
        path.playbackBlocked = true;
        this.onPlaybackBlocked?.();
        throw error;
      }
    }
  }

  setTrackVolume(key: string, volume: number): void {
    const path = this.paths.get(key);
    if (!path || path.volume === volume) return;
    path.volume = volume;
    setVoiceGain(
      path.gain.gain,
      volumeGain(volume, path.shared ? 200 : 500),
      this.context.currentTime,
    );
  }

  removeTrack(key: string): void {
    const path = this.paths.get(key);
    if (!path) return;
    path.active = false;
    path.playback.muted = true;
    path.playback.volume = 0;
    path.playback.pause();
    path.playback.srcObject = null;
    path.playback.removeAttribute("src");
    path.playback.load();
    path.playback.remove();
    path.source.disconnect();
    path.gain.disconnect();
    path.analyser.disconnect();
    this.paths.delete(key);
    if (
      path.shared &&
      !this.disposed &&
      ![...this.paths.values()].some((other) => other.shared)
    ) {
      this.sharedBus?.disconnect();
      this.sharedBus = undefined;
      this.releaseGuard?.();
      this.releaseGuard = undefined;
      this.outputGate.connect(this.outputAnalyser);
    }
    // Remote MediaStreamTracks belong to LiveKit, not to this mixer.
  }

  setMasterVolume(volume: number, immediate = false): void {
    const value = volumeGain(volume, 100, 50);
    if (!immediate && this.masterLevel === value) return;
    this.masterLevel = value;
    const mute = value === 0;
    const fade =
      !immediate &&
      this.masterMuted !== mute &&
      this.outputDevice.audible &&
      this.context.state === "running";
    this.masterMuted = mute;
    const now = this.context.currentTime;
    if (!fade) {
      setVoiceGain(this.master.gain, value, now, immediate);
      if (this.sharedBus)
        setVoiceGain(this.sharedBus.gain, value, now, immediate);
      this.syncOutputGate(immediate);
      return;
    }
    // A listener gesture is a short fade, never a delayed microphone mute.
    // A sink change, logout or device failure still closes the gate at once.
    if (mute) this.cues.clear();
    const end = now + (mute ? 0.095 : 0.145);
    rampGain(this.master.gain, value, now, end - now);
    if (this.sharedBus) rampGain(this.sharedBus.gain, value, now, end - now);
    const gate = this.outputGate.gain;
    gate.cancelScheduledValues(now);
    gate.setValueAtTime(1, now);
    if (mute) gate.setValueAtTime(0, end);
  }

  setOutputDevice(deviceId: string): Promise<void> {
    return this.outputDevice.select(deviceId);
  }

  /** Standalone settings preview only. Never bypass a selected device or
   * route the recording into a published microphone track. */
  playLocalCheck(
    buffer: AudioBuffer,
    finished: () => void,
  ): AudioBufferSourceNode {
    if (
      this.disposed ||
      this.masterMuted ||
      !this.outputDevice.audible ||
      this.context.state !== "running"
    )
      throw new Error("当前收听设备未就绪");
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.master);
    node.onended = () => {
      node.disconnect();
      finished();
    };
    node.start();
    return node;
  }

  private syncOutputGate(immediate = false): void {
    if (this.masterMuted || !this.outputDevice.audible) this.cues.clear();
    setVoiceGain(
      this.outputGate.gain,
      this.masterMuted || !this.outputDevice.audible ? 0 : 1,
      this.context.currentTime,
      immediate,
    );
  }

  // Listen-only. There is no connection to any MediaStreamDestination.
  playCue(kind: SoundCue): void {
    if (this.disposed || this.masterMuted || !this.outputDevice.audible) return;
    try {
      this.cues.play(kind);
    } catch {
      // A failed UI sound must never abort microphone publication or cleanup.
    }
  }

  clearCues(): void {
    this.cues.clear();
  }

  /** End audible output synchronously, even if RTC cleanup is still pending. */
  silenceOutput(): void {
    this.outputDevice.stop();
    this.syncOutputGate(true);
  }

  readLevels(): { tracks: Map<string, number>; overloaded: boolean } {
    const tracks = new Map<string, number>();
    for (const [id, path] of this.paths)
      tracks.set(id, readVoiceLevel(path.analyser).level);
    return {
      tracks,
      overloaded:
        readVoiceLevel(this.outputAnalyser).overloaded ||
        this.compressor.reduction < -6,
    };
  }

  get trackCount(): number {
    return this.paths.size;
  }

  get playbackBlocked(): boolean {
    return [...this.paths.values()].some((path) => path.playbackBlocked);
  }

  async destroy(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.silenceOutput();
    for (const key of this.paths.keys()) this.removeTrack(key);
    this.master.disconnect();
    this.sharedBus?.disconnect();
    this.releaseGuard?.();
    this.compressor.disconnect();
    this.outputGate.disconnect();
    this.outputAnalyser.disconnect();
    if (this.context.state !== "closed") await this.context.close();
  }
}

/** Public LiveKit TrackProcessor contract; it never owns/closes the shared context. */
export class MicrophoneGainProcessor implements TrackProcessor<
  Track.Kind.Audio,
  AudioProcessorOptions
> {
  readonly name = "simplewatch-microphone-gain";
  processedTrack?: MediaStreamTrack;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private gain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private gate: GainNode | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private volume: number;
  private sending = false;
  private inputGate: GainNode | null = null;
  private speech: SpeechLine | null = null;

  constructor(
    volume: number,
    private readonly channels: 1 | 2,
    private intensity: NoiseLevel = 0,
    private readonly onNoise: (state: NoiseState) => void = () => {},
  ) {
    this.volume = volume;
  }

  init(options: AudioProcessorOptions): Promise<void> {
    return this.startInput(options.audioContext, options.track);
  }

  async startInput(
    context: AudioContext,
    raw: MediaStreamTrack,
  ): Promise<void> {
    await this.destroy();
    this.context = context;
    this.source = context.createMediaStreamSource(new MediaStream([raw]));
    this.gain = context.createGain();
    this.analyser = makeAnalyser(context);
    this.compressor = context.createDynamicsCompressor();
    configureVoiceCompressor(this.compressor);
    this.gate = context.createGain();
    this.inputGate = context.createGain();
    this.destination =
      typeof MediaStreamAudioDestinationNode === "function"
        ? new MediaStreamAudioDestinationNode(context, {
            channelCount: this.channels,
            channelCountMode: "explicit",
          })
        : context.createMediaStreamDestination();
    for (const node of [
      this.gain,
      this.analyser,
      this.compressor,
      this.gate,
      this.inputGate,
      this.destination,
    ]) {
      node.channelCount = this.channels;
      node.channelCountMode = "explicit";
      node.channelInterpretation = "speakers";
    }
    setVoiceGain(
      this.gain.gain,
      volumeGain(this.volume, 200),
      context.currentTime,
      true,
    );
    setVoiceGain(
      this.gate.gain,
      this.sending && this.volume > 0 ? 1 : 0,
      context.currentTime,
      true,
    );
    setVoiceGain(
      this.inputGate.gain,
      this.sending && this.volume > 0 ? 1 : 0,
      context.currentTime,
      true,
    );
    this.source.connect(this.inputGate);
    this.speech = new SpeechLine(
      context,
      this.inputGate,
      this.gain,
      this.channels,
      this.onNoise,
    );
    this.speech.setLevel(this.intensity);
    this.speech.setOpen(this.sending && this.volume > 0);
    this.gain.connect(this.analyser);
    this.analyser.connect(this.compressor);
    this.compressor.connect(this.gate);
    this.gate.connect(this.destination);
    const track = this.destination.stream.getAudioTracks()[0];
    if (!track) {
      await this.destroy();
      throw new Error("无法创建麦克风发送音轨");
    }
    this.processedTrack = track;
  }

  restart(options: AudioProcessorOptions): Promise<void> {
    return this.init(options);
  }

  setVolume(volume: number): void {
    const next = volumeGain(volume, 200) * 100;
    if (this.volume === next) return;
    this.volume = next;
    if (this.gain && this.context) {
      setVoiceGain(this.gain.gain, this.volume / 100, this.context.currentTime);
      if (this.sending || this.volume === 0) this.setSending(this.sending);
    }
  }

  setNoiseLevel(level: NoiseLevel): void {
    if (level === this.intensity) return;
    this.intensity = level;
    this.speech?.setLevel(level);
  }

  applyDuringPause(): void {
    if (this.sending && this.volume > 0) this.speech?.applyDuringPause();
  }

  setSending(sending: boolean): void {
    this.sending = sending;
    if (this.inputGate && this.context)
      setVoiceGain(
        this.inputGate.gain,
        sending && this.volume > 0 ? 1 : 0,
        this.context.currentTime,
        true,
      );
    this.speech?.setOpen(sending && this.volume > 0);
    if (this.gate && this.context) {
      setVoiceGain(
        this.gate.gain,
        sending && this.volume > 0 ? 1 : 0,
        this.context.currentTime,
      );
    }
  }

  /** Only a deliberate key-up can finish the already captured syllable.
   * Both gates use the audio clock. No timer, worklet response or SDK lock
   * can allow new microphone samples across this input after release. */
  finishPushToTalk(): number {
    if (
      !this.sending ||
      this.volume === 0 ||
      !this.inputGate ||
      !this.gate ||
      this.context?.state !== "running" ||
      !this.speech?.hasBufferedSpeech
    ) {
      this.setSending(false);
      return 0;
    }
    this.sending = false;
    const now = this.context.currentTime;
    setVoiceGain(this.inputGate.gain, 0, now, true);
    // Five 10 ms blocks, compressor look-ahead and an audio render quantum.
    const tailMs = 65;
    this.gate.gain.setValueAtTime(0, now + tailMs / 1000);
    return tailMs;
  }

  readLevel(): { level: number; overloaded: boolean } {
    return this.analyser
      ? readVoiceLevel(this.analyser)
      : { level: 0, overloaded: false };
  }

  destroy(): Promise<void> {
    this.speech?.dispose();
    this.speech = null;
    this.processedTrack?.stop();
    delete this.processedTrack;
    for (const node of [
      this.source,
      this.inputGate,
      this.gain,
      this.analyser,
      this.compressor,
      this.gate,
      this.destination,
    ]) {
      node?.disconnect();
    }
    this.source = null;
    this.inputGate = null;
    this.gain = null;
    this.analyser = null;
    this.compressor = null;
    this.gate = null;
    this.destination = null;
    this.context = null;
    return Promise.resolve();
  }
}
