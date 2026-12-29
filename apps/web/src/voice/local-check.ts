import { requestInput, releaseMediaListening } from "./media-listening.js";
import { getMicrophoneGain, type AudioPreferences } from "../preferences.js";
import {
  trackVoiceOwnerRelease,
  waitForVoiceOwnerRelease,
} from "../voice-owner-lifecycle.js";
import { VoiceTabCoordinator } from "./tab-coordinator.js";
import { MicrophoneGainProcessor, VoiceAudioGraph } from "./audio-graph.js";
import {
  MICROPHONE_CHANNELS,
  captureConstraints,
  concreteInputDeviceId,
  enumerateVoiceDevices,
  inputSelectionIssue,
  isPermissionError,
  isRelaxableCaptureError,
  noiseLevelFor,
} from "./policy.js";
import {
  preferSystemEchoCancellation,
  readInputProcessing,
} from "./input-processing.js";
import type { InputProcessing, NoiseState } from "./types.js";

export type MicCheckState =
  | { step: "idle" }
  | { step: "permission" | "warming" }
  | { step: "recording"; seconds: number; level: number }
  | {
      step: "saved" | "playing";
      inputProcessing?: InputProcessing | null;
      fallback: boolean;
      quiet: boolean;
      anonymous: boolean;
    }
  | { step: "error"; message: string };

class CheckError extends Error {}
const fallbackMessage = "无法完成试音，请检查输入和收听设备";
const sinkMessage = "收听设备不可用，请重新选择";
const releaseTracks = (stream?: MediaStream) =>
  stream?.getTracks().forEach((t) => t.stop());

/** Lives only during a deliberate standalone device check. No signaling,
 * credentials, uploads, file/blob URLs or persistent audio. */
export class LocalMicCheck {
  private closed = false;
  private graph: VoiceAudioGraph | null = null;
  private tabs: VoiceTabCoordinator | null = null;
  private ctx: AudioContext | null = null;
  private mic?: MediaStream;
  private processor: MicrophoneGainProcessor | null = null;
  private recorder: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private clip: AudioBuffer | null = null;
  private preview: AudioBufferSourceNode | null = null;
  private alarm?: ReturnType<typeof setTimeout>;
  private meter?: ReturnType<typeof setInterval>;
  private phase: MicCheckState["step"] = "idle";
  private fallback = false;
  private inputProcessing: InputProcessing | null = null;
  private quiet = true;
  private anonymous = false;
  private permissionPending = false;
  private cancelWarmup: (() => void) | null = null;

  constructor(
    private readonly id: string,
    private readonly preferences: AudioPreferences,
    private readonly notify: (state: MicCheckState) => void,
  ) {}

  private publish(next: MicCheckState) {
    if (!this.closed) {
      this.phase = next.step;
      this.notify(next);
    }
  }
  private deadline(sec: number, message?: string) {
    clearTimeout(this.alarm);
    this.alarm = setTimeout(() => {
      this.stop(message);
    }, sec * 1000);
  }

  // The system permission sheet can take focus while getUserMedia is pending.
  // Visibility, pagehide and explicit cancellation always override this.
  blur() {
    if (!this.permissionPending) this.stop();
  }
  private checkForeground() {
    if (
      document.visibilityState !== "visible" ||
      document.hasFocus?.() === false
    )
      throw new CheckError("试音已取消，请回到此页重新试音");
  }

  /** Called directly by the button gesture, including AudioContext.resume. */
  async start() {
    if (this.phase !== "idle" || this.closed) return;
    const p = this.preferences;
    if (!p.callVolume) return this.stop("先取消语音静音，再试听");
    this.publish({ step: "permission" });
    try {
      if (
        document.visibilityState !== "visible" ||
        !navigator.mediaDevices?.getUserMedia ||
        !window.AudioContext ||
        typeof AudioWorkletNode === "undefined" ||
        !navigator.locks?.request
      )
        throw new CheckError("当前浏览器不能安全地试音");
      this.deadline(30, "授权等待超时，已取消试音");
      releaseMediaListening();
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx = ctx;
      const graph = new VoiceAudioGraph(
        ctx,
        p.callVolume,
        undefined,
        (state) => {
          if (!["switching", "selected", "default"].includes(state))
            this.stop(sinkMessage);
        },
      );
      this.graph = graph;
      const tabs = new VoiceTabCoordinator(this.id, () => {
        this.stop("试音已结束，语音转到其他页面");
        return Promise.resolve();
      });
      this.tabs = tabs;
      await Promise.all([ctx.resume(), waitForVoiceOwnerRelease(this.id)]);
      if (this.closed) return;
      if (!(await tabs.acquire(false)))
        throw new CheckError("其他页面正在使用语音，未启动试音");
      if (this.closed) return;
      ctx.addEventListener("statechange", this.interrupted);
      if (ctx.state !== "running" || !ctx.audioWorklet)
        throw new CheckError("声音引擎未就绪，请重新试音");
      await Promise.all([
        graph.setOutputDevice(p.outputDeviceId),
        ctx.audioWorklet.addModule("/voice/check-v1.js", {
          credentials: "omit",
        }),
      ]);
      if (this.closed) return;
      let stream: MediaStream;
      let constraints = captureConstraints(p);
      const capture = async () => {
        this.checkForeground();
        this.permissionPending = true;
        try {
          return await requestInput(constraints);
        } finally {
          this.permissionPending = false;
        }
      };
      try {
        stream = await capture();
      } catch (reason) {
        if (this.closed || !isRelaxableCaptureError(reason)) throw reason;
        constraints = captureConstraints(p, true);
        stream = await capture();
      }
      if (this.closed) {
        releaseTracks(stream);
        return;
      }
      this.mic = stream;
      this.checkForeground();
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== "live")
        throw new CheckError("麦克风未就绪");
      track.addEventListener("ended", this.lostInput);
      this.publish({ step: "warming" });
      this.deadline(15, "准备超时，已停止采集");
      if (p.mode === "system") {
        await preferSystemEchoCancellation(track, constraints);
        if (this.closed) return;
        this.checkForeground();
      }
      const settings = track.getSettings();
      const channels = MICROPHONE_CHANNELS;
      let id = concreteInputDeviceId(settings);
      if (!id && settings.groupId) {
        const devices = await enumerateVoiceDevices();
        if (devices) id = concreteInputDeviceId(settings, devices);
      }
      if (this.closed) return;
      const checkSelection = (requested: string, actual: string) => {
        const issue = inputSelectionIssue(requested, actual, (key) =>
          getMicrophoneGain(p, key),
        );
        if (issue) throw new CheckError(issue);
      };
      checkSelection(p.inputDeviceId, id);
      // Exactly like a new room capture: never apply a saved gain to an
      // unidentified physical input. Temporary gain only exists inside rooms.
      this.anonymous = !id;
      const gain = getMicrophoneGain(p, id);
      if (gain === 0) throw new CheckError("输入增益为 0%，请先调整麦克风增益");
      const level = noiseLevelFor(p);
      const warm = new Promise<void>((resolve) => {
        this.cancelWarmup = resolve;
        if (level < 2) resolve();
      });
      const processed = new MicrophoneGainProcessor(
        gain,
        channels,
        level,
        (status: NoiseState) => {
          if (status === "fallback") this.fallback = true;
          if (status !== "loading") this.cancelWarmup?.();
        },
      );
      this.processor = processed;
      await processed.startInput(ctx, track);
      if (this.closed) {
        await processed.destroy();
        return;
      }
      await warm;
      this.cancelWarmup = null;
      if (this.closed) return;
      this.checkForeground();
      // Device labels can become available during the worklet warm-up.
      const current = track.getSettings();
      this.inputProcessing = readInputProcessing(track);
      const currentId = concreteInputDeviceId(current);
      if (currentId) checkSelection(id || p.inputDeviceId, currentId);
      if (
        settings.groupId &&
        current.groupId &&
        current.groupId !== settings.groupId
      )
        throw new CheckError("输入设备已切换，请重新试音");
      const send = processed.processedTrack;
      if (!send || send.readyState !== "live")
        throw new CheckError("未能准备试听音轨");
      const node = new AudioWorkletNode(ctx, "sw-voice-check", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: channels,
        channelCountMode: "explicit",
        processorOptions: { channels },
      });
      this.recorder = node;
      node.onprocessorerror = () => this.stop(fallbackMessage);
      node.port.onmessage = (event: MessageEvent<unknown>) =>
        this.finish(event.data, channels);
      this.source = ctx.createMediaStreamSource(new MediaStream([send]));
      this.source.connect(node);
      node.connect(ctx.destination);
      processed.setSending(true);
      this.publish({ step: "recording", seconds: 4, level: 0 });
      const start = ctx.currentTime;
      this.meter = setInterval(() => {
        const seconds = Math.max(1, Math.ceil(4.15 - ctx.currentTime + start));
        this.publish({
          step: "recording",
          seconds: Math.min(4, seconds),
          level: processed.readLevel().level,
        });
      }, 100);
      this.deadline(6, "试音中断，已停止采集");
    } catch (reason) {
      this.stop(
        reason instanceof CheckError
          ? reason.message
          : isPermissionError(reason)
            ? "未获得麦克风权限，未录制"
            : fallbackMessage,
      );
    }
  }
  private finish(data: unknown, channels: number) {
    if (this.closed || this.phase !== "recording" || !this.ctx) return;
    this.stopRecording();
    const size = this.ctx.sampleRate * 4;
    if (
      !Array.isArray(data) ||
      data.length !== channels ||
      !data.every((v) => v instanceof Float32Array && v.length === size)
    ) {
      this.stop(fallbackMessage);
      return;
    }
    try {
      const clip = this.ctx.createBuffer(channels, size, this.ctx.sampleRate);
      for (const [index, input] of (data as Float32Array[]).entries()) {
        if (input.some((x) => Math.abs(x) > 0.002)) this.quiet = false;
        clip.getChannelData(index).set(input);
        input.fill(0);
      }
      this.clip = clip;
      this.ready();
    } catch {
      this.stop(fallbackMessage);
    }
  }

  private ready() {
    this.publish({
      step: "saved",
      inputProcessing: this.inputProcessing,
      fallback: this.fallback,
      quiet: this.quiet,
      anonymous: this.anonymous,
    });
    this.deadline(60);
  }
  play() {
    if (!this.graph || this.closed || this.phase !== "saved" || !this.clip)
      return;
    try {
      const node = this.graph.playLocalCheck(this.clip, () => {
        if (this.preview !== node || this.closed) return;
        this.preview = null;
        this.ready();
      });
      this.preview = node;
      // Expire after one minute idle, never in the middle of a four-second
      // listen. Still release the lock if the output device hangs.
      this.deadline(6, "试听已中断，录音已清除");
      this.publish({
        step: "playing",
        inputProcessing: this.inputProcessing,
        anonymous: this.anonymous,
        fallback: this.fallback,
        quiet: this.quiet,
      });
    } catch {
      this.stop(sinkMessage);
    }
  }
  private readonly interrupted = () => {
    if (this.ctx?.state !== "running") this.stop("音频已中断，试音已清除");
  };
  private readonly lostInput = () => this.stop("麦克风已断开");
  private stopRecording() {
    clearInterval(this.meter);
    this.cancelWarmup?.();
    this.cancelWarmup = null;
    this.mic
      ?.getAudioTracks()
      .forEach((t) => t.removeEventListener("ended", this.lostInput));
    releaseTracks(this.mic);
    delete this.mic;
    this.processor?.setSending(false);
    void this.processor?.destroy();
    this.processor = null;
    this.source?.disconnect();
    this.source = null;
    const node = this.recorder;
    if (node) {
      node.port.onmessage = null;
      node.onprocessorerror = null;
      node.port.postMessage("stop");
      node.port.close();
      node.disconnect();
      this.recorder = null;
    }
  }
  stop(message?: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.alarm);
    this.stopRecording();
    this.ctx?.removeEventListener("statechange", this.interrupted);
    this.graph?.silenceOutput();
    if (this.preview) {
      this.preview.onended = null;
      this.preview.stop();
      this.preview.disconnect();
      this.preview = null;
    }
    if (this.clip) {
      for (let i = 0; i < this.clip.numberOfChannels; i++)
        this.clip.getChannelData(i).fill(0);
      this.clip = null;
    }
    const drain = this.graph ? this.graph.destroy() : this.ctx?.close();
    const release = this.tabs?.dispose();
    this.tabs = null;
    this.ctx = null;
    this.graph = null;
    void trackVoiceOwnerRelease(
      this.id,
      Promise.allSettled([drain, release]).then(() => undefined),
    );
    this.notify(message ? { step: "error", message } : { step: "idle" });
  }
}
