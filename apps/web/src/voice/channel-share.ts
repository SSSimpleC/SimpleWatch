import {
  Track,
  type Room,
  type LocalTrackPublication,
  type TrackPublication,
} from "livekit-client";
import {
  captureTabAudio,
  captureApplicationAudio,
  isApplicationAudio,
  tabAudioErrorMessage,
} from "./tab-audio.js";
import { ApplicationPreview } from "./application-preview.js";
import type { ShareSource, VoiceSessionState } from "./types.js";

type SharePatch = Pick<
  VoiceSessionState,
  | "audioShare"
  | "audioShareError"
  | "audioShareSource"
  | "shareLevel"
  | "shareHasSignal"
>;

interface Share {
  readonly abort: AbortController;
  readonly room: Room;
  readonly source: ShareSource;
  preview?: ApplicationPreview;
  audio?: MediaStreamTrack;
  published?: LocalTrackPublication;
  deadline?: ReturnType<typeof setTimeout>;
}

// Keep display capture out of the microphone graph, including permission,
// processing, gain, push-to-talk, saved settings and reconnect restoration.
export class ChannelShare {
  private active: Share | null = null;

  constructor(private readonly report: (change: SharePatch) => void) {}

  async start(
    room: Room,
    context: AudioContext,
    source: ShareSource,
  ): Promise<void> {
    if (this.active) return;
    if (navigator.onLine === false) {
      this.report({
        audioShare: "idle",
        audioShareError: "网络已断开，请联网后再共享。",
      });
      return;
    }
    const share: Share = { room, source, abort: new AbortController() };
    this.active = share;
    const { signal } = share.abort;
    const expires = Date.now() + 90_000;
    this.report({
      audioShare: "selecting",
      audioShareError: null,
      audioShareSource: source,
    });
    try {
      // A system picker cannot be closed from JS. Invalidate the intent;
      // captureTabAudio disposes any tracks that arrive after cancellation.
      share.deadline = setTimeout(() => {
        if (this.active === share)
          this.stop("选择已超时，请关闭选源窗口后重试。");
      }, 90_000);
      // The first browser call must be inside the user's original click.
      if (source === "application" && context.state === "suspended")
        void context.resume().catch(() => undefined);
      const audio =
        source === "application"
          ? await captureApplicationAudio(signal)
          : await captureTabAudio(signal);
      clearTimeout(share.deadline);
      if (this.active !== share) {
        audio.stop();
        return;
      }
      share.audio = audio;
      if (Date.now() >= expires) {
        this.stop("选择已超时，已停止采集。");
        return;
      }
      const end = () => {
        if (this.active === share) this.stop("音频已中断，共享已停止。");
      };
      audio.addEventListener("ended", end, { once: true, signal });
      audio.addEventListener("mute", end, { once: true, signal });
      if (
        audio.kind !== "audio" ||
        audio.readyState !== "live" ||
        audio.muted ||
        !audio.enabled
      )
        return end();
      if (source === "application") {
        this.preview(share, context, audio);
        return;
      }
      await this.publish(share, audio);
    } catch (error) {
      if (this.active === share) this.stop(tabAudioErrorMessage(error, source));
    }
  }

  private preview(
    share: Share,
    context: AudioContext,
    audio: MediaStreamTrack,
  ) {
    const timeout = () => {
      if (this.active === share && share.preview)
        this.stop("未确认，已停止本地采集。无声音时请改用标签页。");
    };
    share.preview = new ApplicationPreview(
      context,
      audio,
      (level, ready) => {
        if (this.active !== share || !share.preview) return;
        if (
          audio.readyState !== "live" ||
          audio.muted ||
          !audio.enabled ||
          !isApplicationAudio(audio)
        ) {
          this.stop("音频来源已中断，未发送共享音轨。");
          return;
        }
        this.report({ shareLevel: level, shareHasSignal: ready });
      },
      timeout,
    );
    share.deadline = setTimeout(timeout, 30_000);
    this.report({
      audioShare: "preview",
      shareLevel: 0,
      shareHasSignal: false,
    });
  }

  invalidatePreview() {
    const preview = this.active?.preview;
    if (!preview) return;
    if (preview.expired) this.stop("已超时，未发送共享音轨。");
    else preview.invalidate();
  }

  confirm() {
    const share = this.active;
    if (!share?.preview || !share.audio || share.source !== "application")
      return;
    if (share.preview.expired) return this.stop("已超时，未发送共享音轨。");
    const { audio } = share;
    if (
      !isApplicationAudio(audio) ||
      audio.readyState !== "live" ||
      audio.muted ||
      !audio.enabled
    ) {
      this.stop("音频来源已中断，未发送共享音轨。");
      return;
    }
    if (!share.preview.ready || !navigator.userActivation?.isActive) return;
    clearTimeout(share.deadline);
    share.preview.stop();
    delete share.preview;
    void this.publish(share, audio);
  }

  cancelPending() {
    if (this.active && (!this.active.audio || this.active.preview)) this.stop();
  }

  private async publish(share: Share, audio: MediaStreamTrack) {
    const {
      room,
      abort: { signal },
    } = share;
    try {
      this.report({
        audioShare: "publishing",
        audioShareError: null,
        shareLevel: 0,
        shareHasSignal: false,
      });
      if (signal.aborted) return;
      share.deadline = setTimeout(() => {
        if (this.active === share)
          this.stop("连接超时，已停止共享。请重新选择音源。");
      }, 15_000);
      // Neither title, URL, display video nor system audio is published.
      const publication = await room.localParticipant.publishTrack(audio, {
        name: "channel-audio",
        source: Track.Source.ScreenShareAudio,
        audioPreset: { maxBitrate: 160_000, priority: "medium" },
        forceStereo: audio.getSettings().channelCount !== 1,
        dtx: false,
        red: false,
      });
      clearTimeout(share.deadline);
      if (this.active !== share) {
        this.retire(room, audio);
        return;
      }
      share.published = publication;
      if (!this.checkPublication()) return;
      this.report({ audioShare: "live", audioShareError: null });
    } catch {
      if (this.active === share) this.stop("频道音频发布失败，已停止共享。");
    }
  }

  unpublished(publication: LocalTrackPublication) {
    if (this.active?.published && this.active.published === publication) {
      delete this.active.published;
      this.stop("共享连接已结束。");
    }
  }

  muted(publication: TrackPublication) {
    if (this.active?.published && this.active.published === publication)
      this.stop("共享已被静音，已停止采集。");
  }

  // The SDK may pause an upstream sender without firing a raw track event.
  // Reuse the existing health tick; never request a new capture on recovery.
  checkPublication(): boolean {
    const share = this.active;
    const publication = share?.published;
    if (!share || !publication) return false;
    const audio = share.audio;
    if (
      publication.source !== Track.Source.ScreenShareAudio ||
      audio?.readyState !== "live" ||
      !audio.enabled ||
      audio.muted ||
      (share.source === "application" && !isApplicationAudio(audio)) ||
      publication.isMuted ||
      publication.isUpstreamPaused ||
      !publication.track ||
      publication.track.mediaStreamTrack !== audio
    ) {
      this.stop("共享连接已中断，请重新选择音源。");
      return false;
    }
    return true;
  }

  stop(message: string | null = null) {
    const share = this.active;
    if (!share) return;
    this.active = null;
    clearTimeout(share.deadline);
    share.abort.abort();
    // No cleanup waits on an open system picker or network access. An
    // unfinished publish will retire its own exact track when it settles.
    if (share.audio?.readyState === "live") share.audio.stop();
    share.preview?.stop();
    if (share.published && share.audio) this.retire(share.room, share.audio);
    this.report({
      audioShare: "idle",
      audioShareSource: null,
      audioShareError: message,
      shareLevel: 0,
      shareHasSignal: false,
    });
  }

  private retire(room: Room, track: MediaStreamTrack) {
    void room.localParticipant.unpublishTrack(track).catch(() => undefined);
  }
}
