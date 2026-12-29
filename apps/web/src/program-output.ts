import { applyProgramOutput } from "./preferences.js";

type Mix = { level: number; priming: boolean };
type Path = {
  video: HTMLVideoElement;
  track: MediaStreamTrack | null;
  source: AudioNode;
  gain: GainNode;
};

/** Most browsers use native output. Some mobile browsers read back 1 after
 * element volume writes. Only those devices unlock a separate program bus;
 * it has no microphone inputs, DSP, voice-session ownership or transport. */
export class ProgramOutput {
  private context: AudioContext | null = null;
  private path: Path | null = null;
  // A VOD element can only ever be bound once, even after disconnect().
  private sources = new WeakMap<HTMLVideoElement, AudioNode>();
  private needsGain: boolean | undefined;
  private current: HTMLVideoElement | null = null;
  private preferGraph = false;
  private outputTurn = 0;
  private mix: Mix = { level: 1, priming: false };

  public constructor(private readonly report: (blocked: boolean) => void) {}

  /** Manual live-only comparison. Retain the original track, speaker volume,
   * priming, paused state and RTC transport. Never borrow a VOD element. */
  public async selectLiveOutput(video: HTMLVideoElement, separate: boolean) {
    const stream = video.srcObject;
    if (this.current !== video || !(stream instanceof MediaStream))
      return false;
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState === "ended") return false;
    const turn = ++this.outputTurn;
    if (!separate) {
      this.preferGraph = false;
      if (!this.needsGain || this.mix.level === 0 || this.mix.level === 1)
        this.detach();
      this.restore();
      return true;
    }
    if (typeof AudioContext === "undefined") return false;
    try {
      const context = this.getContext();
      if (context.state !== "running") {
        // A denied gesture can leave resume pending until the next interaction.
        // Bound the UI wait; late settlement must never activate another route.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            context.resume(),
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, 2000);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      }
      if (
        turn !== this.outputTurn ||
        this.current !== video ||
        this.context !== context ||
        video.srcObject !== stream ||
        stream.getAudioTracks()[0] !== track ||
        !this.liveTrack() ||
        context.state !== "running"
      )
        return false;
      this.preferGraph = true;
      this.restore();
      if (this.path?.track === track) return true;
    } catch {
      /* Keep the existing native route on failure. */
    }
    if (turn === this.outputTurn) this.preferGraph = false;
    return false;
  }

  private liveTrack() {
    const stream = this.current?.srcObject;
    const track =
      stream instanceof MediaStream ? stream.getAudioTracks()[0] : null;
    return track && track.readyState !== "ended" ? track : null;
  }

  public get needsLiveBus() {
    return Boolean(this.needsGain && this.mix.level > 0 && this.mix.level < 1);
  }

  public get liveOutput() {
    if (!this.liveTrack()) return null;
    return this.path?.track ? "web-audio" : "native";
  }

  private getContext() {
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: "interactive" });
      this.context.onstatechange = () => this.restore();
    }
    return this.context;
  }

  /** Call synchronously from the play/enable gesture, before any HTTP work. */
  public unlock() {
    if (this.needsGain === undefined) {
      try {
        const probe = document.createElement("video");
        probe.volume = 0.5;
        this.needsGain = Math.abs(probe.volume - 0.5) > 0.01;
      } catch {
        this.needsGain = true;
      }
    }
    if (
      (!this.needsGain && !this.preferGraph) ||
      typeof AudioContext === "undefined"
    )
      return;
    try {
      const context = this.getContext();
      if (context.state === "running") this.restore();
      else
        void context
          .resume()
          .then(() => {
            if (this.context === context) this.restore();
          })
          .catch(() => {
            if (this.context === context) this.report(true);
          });
    } catch {
      this.report(true);
    }
  }

  private restore() {
    if (this.current) this.apply(this.current, this.mix);
  }

  private useNative(video: HTMLVideoElement, mix: Mix) {
    const accepted = applyProgramOutput(video, mix);
    if (!accepted) this.needsGain = true;
    const audible = !mix.priming && mix.level > 0;
    this.report(audible && (!accepted || this.sources.has(video)));
  }

  // A MediaStreamAudioSourceNode keeps playing independently of the video.
  // Follow local playback without touching the microphone or the voice graph.
  private readonly followLivePlayback = () => this.restore();

  // PiP and OS controls may unmute the native player independently.
  private readonly protectLiveMix = () => {
    if (this.path?.track && !this.path.video.muted)
      this.path.video.muted = true;
  };

  public apply(video: HTMLVideoElement, mix: Mix) {
    this.current = video;
    this.mix = mix;
    const stream = video.srcObject;
    const track =
      stream instanceof MediaStream
        ? (stream.getAudioTracks()[0] ?? null)
        : null;
    if (this.path && (this.path.video !== video || this.path.track !== track))
      this.detach();
    const context = this.context;
    const separate = this.preferGraph && !!track;
    const needRoute =
      separate ||
      !!this.path ||
      this.sources.has(video) ||
      (mix.level > 0 && mix.level < 1);
    if (
      (!this.needsGain && !separate) ||
      !context ||
      !needRoute ||
      (!track && !video.hasAttribute("src"))
    ) {
      this.useNative(video, mix);
      return;
    }
    if (!this.path && context.state === "running") {
      try {
        const gain = context.createGain();
        gain.gain.value = 0;
        gain.connect(context.destination);
        let source: AudioNode;
        try {
          source = track
            ? context.createMediaStreamSource(new MediaStream([track]))
            : (this.sources.get(video) ??
              context.createMediaElementSource(video));
          if (!track) this.sources.set(video, source);
        } catch (error) {
          gain.disconnect();
          throw error;
        }
        source.connect(gain);
        this.path = { video, track, source, gain };
        if (track) {
          video.addEventListener("volumechange", this.protectLiveMix);
          video.addEventListener("pause", this.followLivePlayback);
          video.addEventListener("playing", this.followLivePlayback);
        }
      } catch {
        this.useNative(video, mix);
        return;
      }
    }
    if (!this.path) {
      // Never move native audio into a suspended graph.
      this.useNative(video, mix);
      return;
    }
    // The video element remains the sole VOD source. WebRTC has a distinct
    // decoded track, so silence the native copy to prevent echo.
    if (track) applyProgramOutput(video, { level: 0, priming: true });
    else video.muted = mix.priming || mix.level === 0;
    const param = this.path.gain.gain;
    const time = context.currentTime;
    param.cancelScheduledValues(time);
    if (this.level(video) === 0) param.setValueAtTime(0, time);
    else param.setTargetAtTime(mix.level, time, 0.012);
    this.report(context.state !== "running" && mix.level > 0 && !mix.priming);
  }

  public level(video: HTMLVideoElement) {
    if (this.path?.video === video)
      return this.context?.state !== "running" ||
        this.mix.priming ||
        (this.path.track && (video.paused || !this.liveTrack()))
        ? 0
        : this.mix.level;
    return video.muted ? 0 : video.volume;
  }

  private detach() {
    if (this.path?.track) {
      const { video } = this.path;
      video.removeEventListener("volumechange", this.protectLiveMix);
      video.removeEventListener("pause", this.followLivePlayback);
      video.removeEventListener("playing", this.followLivePlayback);
    }
    if (this.path?.track) {
      const { gain } = this.path;
      gain.gain.cancelScheduledValues(gain.context?.currentTime ?? 0);
      gain.gain.setValueAtTime(0, gain.context?.currentTime ?? 0);
    }
    this.path?.source.disconnect();
    this.path?.gain.disconnect();
    this.path = null;
  }

  public release(video: HTMLVideoElement | null) {
    if (video !== this.current) return;
    ++this.outputTurn;
    this.preferGraph = false;
    this.current = null;
    this.detach();
  }

  public dispose() {
    ++this.outputTurn;
    this.preferGraph = false;
    this.current = null;
    this.detach();
    const context = this.context;
    this.context = null;
    this.sources = new WeakMap();
    if (context) {
      context.onstatechange = null;
      void context.close().catch(() => undefined);
    }
  }
}
