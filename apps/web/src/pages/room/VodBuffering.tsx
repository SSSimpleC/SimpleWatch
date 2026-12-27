import { useEffect, useState, type RefObject } from "react";
import type { RoomSnapshot } from "../../api.js";
import { Icon } from "../../components/Prism.js";
import type { VodStatus } from "../../vod-controller.js";
import { isProgramInPictureInPicture } from "./picture-in-picture.js";

type Hint = "hidden" | "waiting" | "retry";

export function isSteadyVodWait(
  room: RoomSnapshot | null,
  status: VodStatus | null,
): status is VodStatus {
  return (
    room?.mode === "vod" &&
    room.transport?.state === "playing" &&
    !!room.media &&
    status?.phase === "buffering" &&
    status.intentId === null &&
    status.activeRevision === room.revision &&
    status.mediaId === room.media.id
  );
}

// Buffering also describes low headroom while playback is advancing. Count
// only consecutive foreground samples with no progress, never background time.
export class VodWait {
  private video: HTMLVideoElement | null = null;
  private position = 0;
  private since = 0;
  private last = 0;

  sample(video: HTMLVideoElement | null, now: number): Hint {
    if (
      !video ||
      !video.isConnected ||
      video.ownerDocument.hidden ||
      isProgramInPictureInPicture(video) ||
      video.paused ||
      video.ended ||
      video.seeking ||
      video.error ||
      video.readyState >= 3
    ) {
      this.video = null;
      return "hidden";
    }
    if (
      this.video !== video ||
      this.position !== video.currentTime ||
      now - this.last > 1500
    ) {
      this.video = video;
      this.position = video.currentTime;
      this.since = now;
    }
    this.last = now;
    const elapsed = now - this.since;
    return elapsed >= 8000 ? "retry" : elapsed >= 1500 ? "waiting" : "hidden";
  }
}

export function VodBuffering({
  videoRef,
  status,
  onRetry,
}: {
  readonly videoRef: RefObject<HTMLVideoElement | null>;
  readonly status: VodStatus;
  readonly onRetry: () => void;
}) {
  const [watch] = useState(() => new VodWait());
  const [hint, setHint] = useState<Hint>("hidden");
  // Reuse the room's UI samples. No playback timer or media writes here.
  useEffect(() => {
    setHint(watch.sample(videoRef.current, performance.now()));
  }, [watch, videoRef, status]);

  if (hint === "hidden") return null;
  return (
    <div className="room-vod-wait">
      <Icon name="wifi" size={17} />
      <span role="status">正在缓冲…</span>
      {hint === "retry" && (
        <button
          type="button"
          className="room-light-action"
          onClick={() => {
            const now = performance.now();
            const next = watch.sample(videoRef.current, now);
            if (next !== "retry") return setHint(next);
            setHint(watch.sample(null, now));
            onRetry();
          }}
        >
          本机重试
        </button>
      )}
    </div>
  );
}
