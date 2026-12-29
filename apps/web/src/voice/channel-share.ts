import {
  Track,
  type Room,
  type LocalTrackPublication,
  type TrackPublication,
} from "livekit-client";
import {
  captureChannelAudio,
  validateChannelAudio,
  tabAudioErrorMessage,
} from "./tab-audio.js";
import type { VoiceSessionState } from "./types.js";

type SharePatch = Pick<
  VoiceSessionState,
  "audioShare" | "audioShareError" | "audioShareSource"
>;

interface Share {
  readonly abort: AbortController;
  readonly room: Room;
  capture?: Awaited<ReturnType<typeof captureChannelAudio>>;
  published?: LocalTrackPublication;
  resumeUntil?: number;
  deadline?: ReturnType<typeof setTimeout>;
}

// Keep display capture out of the microphone graph, including permission,
// processing, gain, push-to-talk, saved settings and reconnect restoration.
export class ChannelShare {
  private active: Share | null = null;

  constructor(private readonly report: (change: SharePatch) => void) {}

  async start(room: Room): Promise<void> {
    if (this.active) return;
    if (navigator.onLine === false) {
      this.report({
        audioShare: "idle",
        audioShareError: "网络已断开，请联网后再共享。",
      });
      return;
    }
    const share: Share = { room, abort: new AbortController() };
    this.active = share;
    const { signal } = share.abort;
    this.report({
      audioShare: "selecting",
      audioShareError: null,
      audioShareSource: null,
    });
    try {
      // Wait for the user's decision. Logout, disconnect and explicit cancel
      // invalidate the attempt even if the OS picker stays open.
      const { audio, source } = await captureChannelAudio(signal);
      if (this.active !== share) {
        if (audio.readyState === "live") audio.stop();
        return;
      }
      share.capture = { audio, source };
      // A browser source may go temporarily silent. LiveKit resumes its
      // sender asynchronously, after the capture track has unmuted.
      audio.addEventListener(
        "unmute",
        () => {
          share.resumeUntil = performance.now() + 5000;
        },
        { signal },
      );
      audio.addEventListener(
        "ended",
        () => {
          if (this.active === share) this.stop("音频采集已结束，共享已停止。");
        },
        { once: true, signal },
      );
      validateChannelAudio(audio, source);
      this.report({
        audioShare: "publishing",
        audioShareError: null,
        audioShareSource: source,
      });
      await this.publish(share, audio);
    } catch (error) {
      if (this.active === share) this.stop(tabAudioErrorMessage(error));
    }
  }

  cancelPending() {
    if (this.active && !this.active.capture) this.stop();
  }

  private async publish(share: Share, audio: MediaStreamTrack) {
    const {
      room,
      abort: { signal },
    } = share;
    try {
      if (signal.aborted) return;
      share.deadline = setTimeout(() => {
        if (this.active === share)
          this.stop("连接超时，已停止共享。请重新选择音源。");
      }, 15_000);
      // Neither title, URL, display video nor system audio is published.
      const publication = await room.localParticipant.publishTrack(audio, {
        name: "channel-audio",
        source: Track.Source.ScreenShareAudio,
        audioPreset: { maxBitrate: 128_000, priority: "medium" },
        forceStereo: true,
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
    if (!share?.capture || !publication) return false;
    const { audio, source } = share.capture;
    try {
      validateChannelAudio(audio, source);
    } catch (error) {
      this.stop(tabAudioErrorMessage(error));
      return false;
    }
    if (
      publication.source !== Track.Source.ScreenShareAudio ||
      publication.isMuted ||
      // LiveKit pauses upstream after a sustained browser mute and resumes
      // on unmute. Keep the same live track through that temporary gap.
      (publication.isUpstreamPaused &&
        !audio.muted &&
        performance.now() >= (share.resumeUntil ?? 0)) ||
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
    const audio = share.capture?.audio;
    if (audio?.readyState === "live") audio.stop();
    if (share.published && audio) this.retire(share.room, audio);
    this.report({
      audioShare: "idle",
      audioShareSource: null,
      audioShareError: message,
    });
  }

  private retire(room: Room, track: MediaStreamTrack) {
    void room.localParticipant.unpublishTrack(track).catch(() => undefined);
  }
}
