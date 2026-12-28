import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import type { MediaItem } from "../../api.js";
import { Icon } from "../../components/Prism.js";
import {
  bindPictureInPicture,
  type PictureInPictureState,
} from "./picture-in-picture.js";
import {
  bindSubtitles,
  nextSubtitle,
  rememberSubtitle,
  type RoomCaptionChoice,
} from "./subtitle-selection.js";
import "./picture-in-picture.css";
import "./subtitle-notice.css";

interface ControlsProps {
  readonly title: string;
  readonly signalTone: string;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
  readonly live: boolean;
  readonly native: boolean;
  readonly playing: boolean;
  readonly liveReady: boolean;
  readonly reconnecting?: boolean;
  readonly host: boolean;
  readonly canControl: boolean;
  readonly pending: boolean;
  readonly allowRate: boolean;
  readonly rate: number;
  readonly volume: number;
  readonly subtitles: MediaItem["subtitles"] | undefined;
  readonly captionSeat: string;
  readonly captionChoice: RefObject<RoomCaptionChoice | undefined>;
  readonly restoreSoundOnly: boolean;
  readonly soundUnlocked: boolean;
  readonly canRestore: boolean;
  readonly fullscreen: boolean;
  readonly theater: boolean;
  readonly children: ReactNode;
  readonly onToggle: () => void;
  readonly onSeek: (offset: number) => void;
  readonly onRate: (rate: number) => void;
  readonly onVolume: (volume: number) => void;
  readonly onToggleMute: () => void;
  readonly onSound: () => void;
  readonly onReconnect: () => void;
  readonly onFullscreen: () => void;
  readonly onTheater: () => void;
}

export function ProgramControls(props: ControlsProps) {
  const {
    videoRef,
    subtitles,
    captionSeat,
    captionChoice,
    live,
    native,
    canControl,
    playing,
    volume,
    fullscreen,
    theater,
    soundUnlocked,
    canRestore,
  } = props;
  const [caption, setCaption] = useState({ selected: "", failed: "" });
  const subtitleControl = useRef<ReturnType<typeof bindSubtitles> | null>(null);
  const subtitleSelect = useRef<HTMLSelectElement>(null);
  const initializedCaptions = useRef<HTMLVideoElement | null>(null);
  const [audioOpen, setAudioOpen] = useState(false);
  const audioRef = useRef<HTMLDivElement>(null);
  const audioToggleRef = useRef<HTMLButtonElement>(null);
  const needsGesture = !soundUnlocked || canRestore;
  const joinViewer = !live && !native && !props.host;
  const waiting = joinViewer && (!playing || props.reconnecting);
  const audioOnly = props.restoreSoundOnly;
  const hostJoin = props.host && playing && needsGesture && !audioOnly;
  const joinButton = (
    <button
      type="button"
      className="room-join"
      disabled={waiting || (live && !props.liveReady && !soundUnlocked)}
      onClick={props.onSound}
    >
      <Icon name={audioOnly ? "volume" : "play"} size={17} />
      {native
        ? "本机播放"
        : waiting
          ? props.reconnecting
            ? "同步重连中"
            : "等待主持人"
          : audioOnly
            ? "恢复声音"
            : live
              ? !props.liveReady && !soundUnlocked
                ? "等待开播"
                : "观看直播"
              : hostJoin
                ? "本机播放"
                : "跟随播放"}
    </button>
  );

  useEffect(() => {
    if (!audioOpen) return;
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !audioRef.current?.contains(event.target)
      )
        setAudioOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setAudioOpen(false);
      audioToggleRef.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [audioOpen]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || live || !subtitles?.length) {
      setCaption({ selected: "", failed: "" });
      return;
    }
    const binding = bindSubtitles(video, setCaption);
    subtitleControl.current = binding;
    if (captionSeat && initializedCaptions.current !== video) {
      initializedCaptions.current = video;
      const restore = nextSubtitle(
        captionSeat,
        subtitles,
        captionChoice.current,
      );
      // A deliberate choice in this seat wins over automatic track selection
      // on a *new* film only. Never re-request a failed track in the background.
      if (
        !native &&
        restore !== undefined &&
        (restore === "" ||
          !Array.from(video.querySelectorAll("track")).some(
            (track) =>
              track.dataset.captionId === restore &&
              track.readyState === track.ERROR,
          ))
      )
        binding.select(restore);
    }
    return () => {
      binding.dispose();
      subtitleControl.current = null;
    };
  }, [subtitles, videoRef, live, native, captionChoice, captionSeat]);

  return (
    <div
      className="room-transport"
      data-live={live}
      data-native={native}
      data-captions={!!caption.selected}
      data-muted={volume === 0 || undefined}
    >
      {!live && !native && props.children}
      <div className="room-controls-row">
        <div className="room-control-group room-audio-zone">
          <div
            className="room-volume"
            ref={audioRef}
            data-expanded={audioOpen}
            onBlur={(event) => {
              if (
                event.relatedTarget &&
                !event.currentTarget.contains(event.relatedTarget)
              )
                setAudioOpen(false);
            }}
          >
            <button
              className="room-tool room-volume-trigger"
              type="button"
              title={volume ? "节目静音" : "恢复节目音量"}
              aria-label={volume ? "节目静音" : "恢复节目音量"}
              onClick={props.onToggleMute}
            >
              <Icon name={volume ? "volume" : "volume-off"} size={21} />
            </button>
            <button
              className="room-tool room-volume-toggle"
              ref={audioToggleRef}
              aria-label="调整节目音量"
              aria-expanded={audioOpen}
              type="button"
              onClick={() => setAudioOpen((previous) => !previous)}
            >
              <Icon name={volume ? "volume" : "volume-off"} size={21} />
            </button>
            <div className="room-volume-popover">
              <button
                type="button"
                className="room-tool"
                aria-label={volume ? "节目静音" : "恢复节目音量"}
                onClick={props.onToggleMute}
              >
                <Icon name={volume ? "volume" : "volume-off"} size={20} />
              </button>
              <input
                className="room-range"
                aria-label="节目音量"
                type="range"
                min={0}
                max={100}
                value={volume}
                style={{ "--level": volume + "%" } as CSSProperties}
                onChange={(event) => props.onVolume(Number(event.target.value))}
              />
              <output aria-live="off">{volume}%</output>
            </div>
          </div>
          {!native && props.host && (audioOnly || hostJoin)
            ? joinButton
            : (theater || fullscreen) && (
                <span
                  className="screen-caption"
                  data-signal={live ? props.signalTone : undefined}
                  title={props.title}
                >
                  {live ? "LIVE · " : ""}
                  {props.title}
                </span>
              )}
        </div>
        {!live && !native ? (
          <div className="room-control-group room-play-group">
            {props.host ? (
              <>
                <button
                  type="button"
                  className="room-tool room-skip"
                  disabled={!canControl}
                  aria-label="−10s"
                  title="后退 10 秒"
                  onClick={() => props.onSeek(-10)}
                >
                  <TenSeconds />
                </button>
                <button
                  type="button"
                  className="room-tool room-toggle"
                  disabled={!canControl || props.pending}
                  aria-label={playing ? "Ⅱ 暂停" : "▶ 播放"}
                  title={playing ? "暂停" : "播放"}
                  onClick={props.onToggle}
                >
                  <Icon name={playing ? "pause" : "play"} size={25} />
                </button>
                <button
                  type="button"
                  className="room-tool room-skip"
                  disabled={!canControl}
                  aria-label="+10s"
                  title="前进 10 秒"
                  onClick={() => props.onSeek(10)}
                >
                  <TenSeconds forward />
                </button>
              </>
            ) : needsGesture || waiting ? (
              joinButton
            ) : (
              <span className="room-follows">
                <Icon name="play" size={15} />
                跟随中
              </span>
            )}
          </div>
        ) : needsGesture ? (
          <div className="room-control-group room-play-group">{joinButton}</div>
        ) : live ? (
          <button
            type="button"
            className="room-reconnect"
            aria-label="重新连接节目"
            title="重新连接节目"
            onClick={props.onReconnect}
          >
            <Icon name="refresh" size={18} />
            <span>重新连接</span>
          </button>
        ) : (
          <span className="room-native-note">原生对照</span>
        )}
        <div className="room-control-group room-view-tools">
          <div className="room-aux-tools">
            {!live && !native && (
              <label
                className="room-speed"
                title={canControl ? "播放速度" : "跟随主持人的速度"}
              >
                <select
                  disabled={!canControl || !props.allowRate}
                  aria-label="播放速度"
                  value={props.rate}
                  onChange={(event) => props.onRate(Number(event.target.value))}
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => (
                    <option key={rate} value={rate}>
                      {rate}×
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!live && Boolean(subtitles?.length) && (
              <label
                className="room-tool room-subtitle"
                title="字幕"
                data-active={Boolean(caption.selected)}
              >
                <Icon name="subtitles" size={21} />
                <select
                  aria-label="字幕"
                  ref={subtitleSelect}
                  value={caption.selected}
                  onChange={(event) => {
                    const id = event.currentTarget.value;
                    if (
                      !native &&
                      subtitles &&
                      captionSeat &&
                      subtitleControl.current
                    )
                      captionChoice.current = rememberSubtitle(
                        captionSeat,
                        subtitles,
                        id,
                      );
                    subtitleControl.current?.select(id);
                  }}
                >
                  <option value="">关闭字幕</option>
                  {subtitles?.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label || item.language}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {caption.failed && (
              <div className="room-subtitle-notice">
                <span role="status">字幕加载失败</span>
                <button
                  type="button"
                  className="room-light-action"
                  onClick={() => {
                    subtitleControl.current?.select(caption.failed);
                    subtitleSelect.current?.focus({ preventScroll: true });
                  }}
                >
                  重试字幕
                </button>
                <button
                  type="button"
                  className="room-tool"
                  aria-label="关闭字幕提示"
                  onClick={() => {
                    subtitleControl.current?.select("");
                    subtitleSelect.current?.focus({ preventScroll: true });
                  }}
                >
                  <Icon name="x" size={18} />
                </button>
              </div>
            )}
            <PictureInPictureButton
              videoRef={videoRef}
              soundUnlocked={soundUnlocked}
            />
          </div>
          <button
            type="button"
            className="room-tool room-web-fullscreen"
            aria-label={theater ? "退出网页全屏" : "网页全屏"}
            title={theater ? "退出网页全屏" : "网页全屏"}
            aria-pressed={theater}
            onClick={props.onTheater}
          >
            <Icon name={theater ? "shrink" : "expand"} size={20} />
          </button>
          <button
            type="button"
            className="room-tool"
            aria-label={fullscreen ? "退出屏幕全屏" : "屏幕全屏"}
            title={fullscreen ? "退出屏幕全屏" : "屏幕全屏"}
            aria-pressed={fullscreen}
            onClick={props.onFullscreen}
          >
            <Icon name={fullscreen ? "minimize" : "fullscreen"} size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}

function PictureInPictureButton({
  videoRef,
  soundUnlocked,
}: Pick<ControlsProps, "videoRef" | "soundUnlocked">) {
  const [state, setState] = useState<PictureInPictureState>();
  const control = useRef<ReturnType<typeof bindPictureInPicture> | null>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const binding = bindPictureInPicture(video, setState);
    control.current = binding;
    return () => {
      control.current = null;
      binding.dispose();
    };
  }, [videoRef]);

  if (!state || (!soundUnlocked && !state.active)) return null;
  if (!state.available && !state.notice) return null;
  const label = state.active ? "退出画中画" : "画中画";
  return (
    <>
      {state.available && (
        <button
          type="button"
          className="room-tool room-pip"
          title={label}
          aria-label={label}
          aria-pressed={state.active}
          aria-busy={state.pending}
          disabled={state.pending}
          onClick={() => void control.current?.toggle(soundUnlocked)}
        >
          <Icon name="pip" size={21} />
        </button>
      )}
      {state.notice && (
        <span role="status" className="room-pip-notice">
          {state.notice}
        </span>
      )}
    </>
  );
}

// One circular motion and the actual interval are legible without a caption.
function TenSeconds({ forward = false }: { readonly forward?: boolean }) {
  return (
    <svg
      width="27"
      height="27"
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
    >
      <g
        transform={forward ? "translate(28 0) scale(-1 1)" : undefined}
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M8 5.6a10.6 10.6 0 1 1-3.7 4.6M8 1.7v4.5h4.3" />
      </g>
      <text
        x="14.1"
        y="18.2"
        fill="currentColor"
        fontSize="10.5"
        letterSpacing="-0.4"
        fontWeight="650"
        textAnchor="middle"
      >
        10
      </text>
    </svg>
  );
}
