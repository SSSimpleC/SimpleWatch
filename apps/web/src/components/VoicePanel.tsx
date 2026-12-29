import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { Icon } from "./Prism.js";
import { InputReport, SystemInput } from "./InputProcessing.js";
import {
  supportsTabAudio,
  supportsApplicationAudio,
} from "../voice/tab-audio.js";
import { followStripControl } from "./strip-flyout.js";
import {
  getMicrophoneGain,
  isRememberableMicrophoneDevice,
  withMicrophoneGain,
  type AudioPreferenceEdit,
  type AudioPreferences,
} from "../preferences.js";
import {
  sinkWarning,
  supportsVoiceOutputSelection,
  type VoiceSinkState,
} from "../voice/output-device.js";
import type { PushToTalkSource } from "../voice/session.js";
import { isUnmodifiedPress } from "../voice/push-to-talk-key.js";
import type {
  NoiseState,
  NoiseLevel,
  InputProcessing,
  VoiceParticipantState,
  VoiceSessionState,
  ShareSource,
  VoiceMicrophoneIssue,
} from "../voice/types.js";
import "./voice-panel.css";
import "./channel-share.css";

export interface ShareControls {
  stage: NonNullable<VoiceSessionState["audioShare"]>;
  error: string | null;
  source: ShareSource | null;
  level: number;
  hasSignal: boolean;
  start(this: void, source: ShareSource): void;
  confirm(this: void): void;
  cancelPending(this: void): void;
  stop(this: void): void;
  senders: readonly VoiceParticipantState[];
  adjust(this: void, accountId: string, volume: number): void;
}

export interface VoicePanelProps {
  channel?: ReactNode;
  immersive?: boolean;
  preferences: AudioPreferences;
  onPreferencesChange(edit: AudioPreferenceEdit): void;
  selfName: string;
  noiseState?: NoiseState;
  inputProcessing?: InputProcessing | null;
  share?: ShareControls;
  onApplyNoise?(this: void): void;
  temporaryGain?: number;
  onTemporaryGain?(this: void, value: number): void;
  connection:
    | "idle"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "error"
    | "other-tab"
    | "unsupported";
  output: "awaiting-gesture" | "running" | "interrupted" | "failed";
  microphone: "off" | "requesting" | "armed" | "transmitting" | "error";
  microphoneIssue?: VoiceMicrophoneIssue | null;
  inputDevices: readonly { deviceId: string; label: string }[];
  outputDevices: readonly { deviceId: string; label: string }[];
  sink: VoiceSinkState;
  onRetryOutput(this: void): void;
  onEntryChange(this: void, enabled: boolean): void;
  restoreBlocked: boolean;
  effectiveInputDeviceId?: string;
  microphoneLevel?: number;
  microphoneOverloaded?: boolean;
  outputOverloaded?: boolean;
  channels?: 1 | 2 | null;
  error?: string | null;
  microphoneError?: string | null;
  diagnostics?: readonly { label: string; value: string }[];
  onEnableAudio(this: void): void;
  onToggleMicrophone(this: void): void;
  onRetry(this: void): void;
  onTakeover?(this: void): void;
  onPushToTalk(
    this: void,
    pressed: boolean,
    regularRelease: boolean,
    source: PushToTalkSource,
  ): boolean | undefined;
}

const connectionText: Record<VoicePanelProps["connection"], string> = {
  idle: "等待加入语音",
  connecting: "正在连接语音",
  connected: "已加入语音频道",
  reconnecting: "语音正在重连",
  error: "语音连接待重试",
  "other-tab": "语音由另一标签页使用",
  unsupported: "此浏览器暂不支持增强语音",
};

const microphoneText: Record<VoicePanelProps["microphone"], string> = {
  off: "麦克风关闭 · 未采集",
  requesting: "等待麦克风授权",
  armed: "按键待命 · 麦克风仍在使用",
  transmitting: "麦克风开启 · 正在发送",
  error: "麦克风暂不可用",
};

const sendState = {
  recovering: { title: "发言恢复中", detail: "正在核验麦克风连接" },
  interrupted: { title: "输入中断", detail: "麦克风仍开启，音频暂时中断" },
  unpublished: {
    title: "发送中断",
    detail: "未能发送语音，可关闭麦克风后重开",
  },
} as const;

export function microphonePresentation(
  microphone: VoicePanelProps["microphone"],
  issue: VoicePanelProps["microphoneIssue"],
  gain: number,
) {
  const capturing = microphone === "armed" || microphone === "transmitting";
  const interruption = capturing && issue ? sendState[issue] : null;
  const mutedInput = capturing && gain === 0;
  return {
    issue: interruption,
    mutedInput,
    micStatus:
      interruption?.detail ??
      (mutedInput ? "增益为零 · 仍在采集" : microphoneText[microphone]),
  };
}

const avatarColors = [
  ["#abcaff", "#729ee7"],
  ["#c9b5ff", "#9e8ddc"],
  ["#9eecd9", "#60c1b9"],
  ["#f7c6ad", "#e49986"],
  ["#f7b6d7", "#cb82c5"],
  ["#f5dfa4", "#cbad73"],
] as const;

/** The room roster and listening mixer use the same, stable person markers. */
export function VoiceAvatar({
  name,
  size = 36,
  speaking = false,
  level = 0,
}: {
  name: string;
  size?: number;
  speaking?: boolean;
  level?: number;
}) {
  const characters = Array.from(name.trim());
  // An uppercase prefix (e.g. FJ) remains identifiable when the full
  // nickname does not fit beside the microphone controls.
  const initials = /^[A-Z]{2}/.test(name)
    ? name.slice(0, 2)
    : (characters[0]?.toUpperCase() ?? "·");
  const hash = characters.reduce(
    (result, char) =>
      (Math.imul(result, 31) + (char.codePointAt(0) ?? 0)) >>> 0,
    0,
  );
  const tint = (hash ^ (hash >>> 1) ^ (hash >>> 9)) >>> 0;
  const [light, dark] =
    avatarColors[tint % avatarColors.length] ?? avatarColors[0];
  return (
    <span
      className="voice-avatar"
      data-pair={initials.length === 2 || undefined}
      aria-hidden="true"
      data-speaking={speaking}
      style={
        {
          "--person-size": `${size}px`,
          "--person-light": light,
          "--person-dark": dark,
          "--person-energy": Number.isFinite(level)
            ? Math.min(1, Math.max(0, level) * 3)
            : 0,
        } as CSSProperties
      }
    >
      {initials}
    </span>
  );
}

export function NoiseDial({
  preferences,
  onChange,
  state,
}: {
  preferences: AudioPreferences;
  onChange(this: void, level: NoiseLevel): void;
  state?: NoiseState | undefined;
}) {
  const labels = ["关闭", "基础", "轻度", "均衡", "强力"] as const;
  const value =
    preferences.mode === "original" ? 0 : (preferences.noiseLevel ?? 2);
  const id = useId();
  return (
    <div className="voice-depth" data-level={value}>
      <div>
        <label htmlFor={id}>降噪强度</label>
        <output htmlFor={id}>
          {state === "loading"
            ? "正在准备"
            : state === "waiting" && value > 1
              ? "等待停顿"
              : state === "fallback" && value > 1
                ? "已回退到基础"
                : labels[value]}
        </output>
      </div>
      <div
        className="voice-depth-switch"
        style={{ "--level": value } as CSSProperties}
      >
        <input
          id={id}
          type="range"
          min={0}
          max={4}
          step={1}
          value={value}
          aria-label="降噪强度"
          aria-valuetext={labels[value]}
          onChange={(e) => onChange(Number(e.target.value) as NoiseLevel)}
        />
        <div className="voice-depth-stops">
          {labels.map((text, index) => (
            <button
              key={text}
              type="button"
              tabIndex={-1}
              aria-label={"降噪：" + text}
              aria-pressed={index === value}
              onClick={() => onChange(index as NoiseLevel)}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SharedLevel({
  name,
  account,
  preferences,
  controls,
}: {
  name: string;
  account: string;
  preferences: AudioPreferences;
  controls: ShareControls;
}) {
  const id = useId();
  const muted = preferences.participantVolumes[account] === 0;
  return (
    <div className="share-level">
      <AudioLevelControl
        id={id}
        label={name + " 的共享音量"}
        value={preferences.sharedVolumes?.[account] ?? 35}
        maximum={100}
        disabled={muted}
        hint={muted ? "已静音该成员，恢复成员声音后可调节。" : undefined}
        onChange={(volume) => controls.adjust(account, volume)}
      />
    </div>
  );
}

function shareStatus({ source, stage }: ShareControls) {
  const what = source === "application" ? "应用声音" : "标签页声音";
  switch (stage) {
    case "selecting":
      return "正在选择" + what;
    case "preview":
      return "本机预检中，共享音轨尚未发送";
    case "publishing":
      return "正在连接频道";
    case "live":
      return what + "共享中";
    case "idle":
      return "频道声音共享已停止";
  }
}

/** Deliberately separate from the mic: a red mic is not a stopped share. */
export function ShareStop({
  controls,
}: {
  controls: ShareControls | undefined;
}) {
  if (!controls || controls.stage === "idle") return null;
  const live = controls.stage === "live";
  return (
    <button
      type="button"
      className="channel-share-stop"
      onClick={controls.stop}
      aria-label={
        shareStatus(controls) +
        (live ? "，停止向语音频道共享声音" : "，取消共享")
      }
      title={shareStatus(controls)}
    >
      <Icon name="tab-audio" size={17} />
      <span>
        {live
          ? controls.source === "application"
            ? "应用声音共享中"
            : "声音共享中"
          : controls.stage === "selecting"
            ? "正在选源"
            : controls.stage === "preview"
              ? "本机预检"
              : "正在连接"}
      </span>
      <b>{live ? "停止" : "取消"}</b>
    </button>
  );
}

function ShareSettings({
  controls,
  preferences,
  connected,
  micActive,
}: {
  controls: ShareControls;
  preferences: AudioPreferences;
  connected: boolean;
  micActive: boolean;
}) {
  const [choice, choose] = useState<ShareSource>("tab");
  const supported = supportsTabAudio();
  const active = controls.stage !== "idle";
  const live = controls.stage === "live";
  const preview = controls.stage === "preview";
  const application = (controls.source ?? choice) === "application";
  const hint = useId();
  const owner = useRef(controls);
  owner.current = controls;
  useEffect(() => () => owner.current.cancelPending(), []);
  return (
    <section
      className="voice-option-group share-options"
      aria-label="频道共享音频"
    >
      <div className="share-line">
        <span>
          <Icon name="tab-audio" size={19} />
          {live
            ? application
              ? "应用声音共享中"
              : "标签页共享中"
            : preview
              ? "本机预检"
              : "频道音频"}
        </span>
        {(supported || active) && (
          <button
            className="share-action"
            type="button"
            data-active={active}
            disabled={!connected && !active}
            aria-describedby={hint}
            onClick={active ? controls.stop : () => controls.start(choice)}
          >
            {live
              ? "停止共享声音"
              : active
                ? "取消共享"
                : application
                  ? "选择应用窗口"
                  : "共享标签页声音"}
          </button>
        )}
      </div>
      {!active && supportsApplicationAudio() && (
        <div className="share-source" role="group" aria-label="声音来源">
          <button
            type="button"
            aria-pressed={!application}
            onClick={() => choose("tab")}
          >
            网页标签页
          </button>
          <button
            type="button"
            aria-pressed={application}
            onClick={() => choose("application")}
          >
            应用声音（试用）
          </button>
        </div>
      )}
      <div id={hint} className="share-hint">
        <p>
          {preview
            ? "共享音轨尚未发送。请确认选的是独立播放器，不是浏览器或通话软件。整个应用的声音（含提醒）将发给全频道。30 秒内未确认将停止。"
            : active
              ? controls.stage === "selecting"
                ? application
                  ? "选播放器窗口并勾选应用音频，不要选系统音频。"
                  : "选另一个播放标签页并勾选共享音频。"
                : "关麦、关房不会停止共享。换内容前请先停止；同时开麦建议戴耳机。"
              : !supported
                ? "本机可收听。发起共享请使用桌面版 Chrome 或 Edge。"
                : application
                  ? "仅选独立播放器，勾选应用音频。包括其他窗口和通知声。不要选浏览器、通话软件或系统音频。"
                  : "选普通窗口中的独立播放页，勾选共享音频。之后该页的声音全频道可听。不发画面，勿选本站或正直播的内容。"}
        </p>
        {micActive && supported && !live && (
          <p className="share-mic-note">
            开麦时外放声仍可能传出，请先关麦或戴耳机。
          </p>
        )}
      </div>
      {preview && (
        <>
          <div className="share-preview">
            <AudioMeter label="应用声音输入电平" level={controls.level} />
            <span role="status">
              {controls.hasSignal
                ? "已检测到声音"
                : "请播放声音；受保护的内容可能无声"}
            </span>
          </div>
          <button
            type="button"
            className="share-confirm"
            disabled={!controls.hasSignal || !connected}
            aria-describedby={hint}
            onClick={controls.confirm}
          >
            确认共享应用声音
          </button>
        </>
      )}
      {controls.error && (
        <p className="dock-tip" role="status">
          {controls.error}
        </p>
      )}
      {controls.senders.map(
        (sender) =>
          sender.accountId && (
            <SharedLevel
              key={sender.accountId}
              name={sender.nickname}
              account={sender.accountId}
              preferences={preferences}
              controls={controls}
            />
          ),
      )}
    </section>
  );
}

type StripKey = "mic" | "listen";
export function VoicePanel(props: VoicePanelProps) {
  const id = useId();
  const drawer = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<StripKey | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const dismissTimer = useRef(0);
  const focusGain = useRef<StripKey | null>(null);
  useLayoutEffect(() => {
    const control = root.current?.querySelector<HTMLElement>(
      '.dock-control[data-expanded="true"]',
    );
    const panel = control?.querySelector<HTMLElement>(".fader-bubble");
    if (active && focusGain.current === active)
      panel?.querySelector("input")?.focus({ preventScroll: true });
    focusGain.current = null;
    if (active && panel && control) return followStripControl(control, panel);
  }, [active]);
  useEffect(() => {
    const dock = root.current;
    const shell = dock?.closest<HTMLElement>(".room-shell");
    if (!dock || !shell || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      shell.style.setProperty("--listening-height", dock.offsetHeight + "px");
    });
    observer.observe(dock);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--listening-height");
    };
  }, []);
  const { preferences: p, microphone, connection } = props;
  const sharing = props.share && props.share.stage !== "idle";
  const shared = props.share?.senders.some((sender) => sender.sharingAudio);
  const capturing = microphone === "armed" || microphone === "transmitting";
  const pending = microphone === "requesting";
  const disabled = !capturing && !pending && connection !== "connected";
  const device =
    props.effectiveInputDeviceId ||
    (!capturing &&
    props.inputDevices.some((d) => d.deviceId === p.inputDeviceId)
      ? p.inputDeviceId
      : "");
  const known = isRememberableMicrophoneDevice(device);
  const temporary = !known && capturing && Boolean(props.onTemporaryGain);
  const savedMute = temporary && getMicrophoneGain(p) === 0;
  const gain = temporary
    ? (props.temporaryGain ?? 100)
    : getMicrophoneGain(p, device);
  const update = (change: Partial<AudioPreferences>) =>
    props.onPreferencesChange((current) => ({ ...current, ...change }));
  const gainChange = (value: number) =>
    temporary
      ? props.onTemporaryGain?.(value)
      : props.onPreferencesChange((current) =>
          withMicrophoneGain(current, value, device),
        );
  const volumeChange = (value: number) => update({ callVolume: value });
  const needsOutput = connection === "connected" && props.output !== "running";
  const warning = sinkWarning[props.sink];
  const canResumeInHeader =
    needsOutput && !warning && props.microphoneIssue === "interrupted";
  const { issue, mutedInput, micStatus } = microphonePresentation(
    microphone,
    props.microphoneIssue,
    gain,
  );
  const transmitting =
    microphone === "transmitting" &&
    !issue &&
    !mutedInput &&
    connection === "connected";
  const listenLabel = p.callVolume === 0 ? "恢复语音总音量" : "静音所有语音";
  const micLabel = capturing
    ? "关闭麦克风"
    : pending
      ? "取消开麦"
      : p.pushToTalk
        ? "启用按键说话"
        : "打开麦克风";
  const localState =
    issue?.title ??
    (mutedInput
      ? "增益为零"
      : (
          {
            off: "麦克风关闭",
            requesting: "等待授权",
            armed: "按键待命",
            transmitting: "麦克风开启",
            error: "开麦失败",
          } as const
        )[microphone]);
  const summary =
    connection === "connected" ? localState : connectionText[connection];
  const notice = warning
    ? "收听暂停"
    : (issue?.title ??
      (mutedInput
        ? "增益为零"
        : props.microphoneError
          ? "开麦失败"
          : props.error
            ? "连接异常"
            : props.restoreBlocked && !capturing && p.microphoneOnEntry
              ? "未恢复开麦"
              : undefined));
  const show = (key: StripKey | null) => {
    window.clearTimeout(dismissTimer.current);
    setActive(key);
  };
  const hide = () => {
    window.clearTimeout(dismissTimer.current);
    dismissTimer.current = window.setTimeout(() => {
      if (
        !root.current?.querySelector(
          ".dock-gain:active, .dock-control :focus-visible, .dock-control:hover",
        )
      )
        setActive(null);
    }, 175);
  };
  useEffect(
    () => () => {
      window.clearTimeout(dismissTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!active) return;
    const close = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) show(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [active]);
  function open(event: { currentTarget: HTMLButtonElement }) {
    show(null);
    returnFocus.current = event.currentTarget;
    event.currentTarget.focus({ preventScroll: true });
    if (!drawer.current?.open) drawer.current?.showModal();
    setExpanded(true);
  }
  function control(key: StripKey) {
    const mic = key === "mic";
    const action = mic ? micLabel : listenLabel;
    const label = mic ? "麦克风增益" : "语音总音量";
    const value = mic ? gain : p.callVolume;
    const maximum = mic ? 200 : 100;
    const off = mic ? !capturing : value === 0;
    const change = mic ? gainChange : volumeChange;
    const blocked = mic && ((!known && !temporary) || savedMute);
    return (
      <div
        className="dock-control"
        data-expanded={active === key}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          // Opening a member's mixer is deliberate; passing over a voice
          // button en route to the slider must not open a second mixer.
          if (
            event.currentTarget
              .closest(".audience-panel")
              ?.querySelector(
                ".company-strip .seat-mixer, .viewer-readiness[open], .seat-dock-content",
              )
          )
            return;
          // Hover must not hide a keyboard adjustment and send the next
          // arrow key to the Host's room-wide seek shortcut.
          if (
            active !== key &&
            root.current?.querySelector(
              ".dock-control[data-expanded=true] :focus-visible, .dock-gain:active",
            )
          )
            return;
          show(key);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") hide();
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) hide();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget
              .querySelector("button")
              ?.focus({ preventScroll: true });
            show(null);
          }
        }}
      >
        <button
          className="dock-orb"
          type="button"
          aria-label={action}
          aria-description={
            (mic && issue ? issue.detail + "。" : "") +
            label +
            "，" +
            value +
            "%。三点菜单可精确调节。"
          }
          data-off={off}
          data-issue={(mic && (Boolean(issue) || mutedInput)) || undefined}
          data-mic={mic}
          aria-pressed={mic ? capturing : off}
          disabled={mic && disabled}
          onFocus={(e) => {
            if (e.currentTarget.matches(":focus-visible")) show(key);
          }}
          onClick={() =>
            mic
              ? props.onToggleMicrophone()
              : volumeChange(off ? p.previousCallVolume || 50 : 0)
          }
          onKeyDown={(e) => {
            if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !blocked) {
              e.preventDefault();
              e.stopPropagation();
              // An input in a hidden bubble cannot receive focus until commit.
              if (active === key)
                e.currentTarget.parentElement
                  ?.querySelector("input")
                  ?.focus({ preventScroll: true });
              else focusGain.current = key;
              show(key);
            }
          }}
        >
          <Icon
            name={
              mic
                ? off
                  ? "mic-off"
                  : "mic"
                : off
                  ? "headphones-off"
                  : "headphones"
            }
            size={21}
          />
        </button>
        <div className="fader-bubble" hidden={active !== key}>
          <strong>{label}</strong>
          {blocked ? (
            <span>{savedMute ? "所选设备增益为 0%" : "开麦后调节"}</span>
          ) : (
            <>
              <output>{value}%</output>
              <input
                type="range"
                className="dock-gain"
                aria-label={label}
                aria-orientation="vertical"
                style={
                  { "--fill": (100 * value) / maximum + "%" } as CSSProperties
                }
                min={0}
                max={maximum}
                step={1}
                value={value}
                aria-valuetext={value + "%"}
                onChange={(e) => change(Number(e.target.value))}
                onPointerUp={hide}
                onPointerCancel={hide}
              />
              <button
                className="dock-reset"
                aria-label={label + "重置为" + (mic ? "100%" : "50%")}
                type="button"
                onClick={() => change(mic ? 100 : 50)}
              >
                <Icon name="refresh" size={15} />
                {mic ? "100%" : "50%"}
              </button>
            </>
          )}
        </div>
      </div>
    );
  }
  const listeningMessage = warning ? (
    <div className="dock-notice">
      <span role="alert">
        {warning} 已暂停收听，
        {capturing ? "麦克风仍在使用。" : "节目不受影响。"}
      </span>
      <button type="button" onClick={props.onRetryOutput}>
        重试收听
      </button>
      <button type="button" onClick={() => update({ outputDeviceId: "" })}>
        改用系统默认
      </button>
    </div>
  ) : connection === "other-tab" && props.onTakeover ? (
    <button type="button" className="dock-connect" onClick={props.onTakeover}>
      在此标签页使用语音
    </button>
  ) : connection === "error" || connection === "idle" ? (
    <button type="button" className="dock-connect" onClick={props.onRetry}>
      重新连接语音
    </button>
  ) : needsOutput ? (
    <button
      type="button"
      className="dock-connect"
      onClick={props.onEnableAudio}
    >
      <Icon name="headphones" size={18} />
      {props.output === "awaiting-gesture" ? "启用语音收听" : "恢复语音收听"}
    </button>
  ) : null;
  const captureMessage = (
    <>
      {props.restoreBlocked &&
        !capturing &&
        connection === "connected" &&
        p.microphoneOnEntry && (
          <p className="dock-tip" role="status">
            暂未恢复麦克风，请手动开启。
          </p>
        )}
      {props.microphoneError && (
        <p className="dock-tip" role="alert">
          {props.microphoneError}
          {!warning &&
            !needsOutput &&
            !props.microphoneError.includes("收听") &&
            "；收听与影片播放不受影响。"}
        </p>
      )}
      {props.error && (
        <p className="dock-tip" role="alert">
          {props.error}
        </p>
      )}
      {mutedInput && !issue && (
        <p className="dock-tip" role="status">
          {savedMute
            ? "仍在采集。先在「声音与设备」调高所选麦克风增益，再调整本次增益。"
            : "当前增益为 0%，麦克风仍在采集。"}
        </p>
      )}
    </>
  );
  return (
    <div className="voice-panel" ref={root}>
      <span className="sr-only" role="status" aria-atomic="true">
        {!expanded &&
          props.share &&
          (props.share.error ?? shareStatus(props.share))}
      </span>
      <div className="voice-panel__desktop" aria-label="语音设置" role="group">
        <div className="dock-messages">
          {!expanded && (
            <>
              {listeningMessage}
              {captureMessage}
              {issue && (
                <p className="dock-tip" role="status">
                  {issue.detail}
                </p>
              )}
            </>
          )}
        </div>
        <div className="dock-main">
          <button
            type="button"
            className="dock-person"
            onClick={open}
            aria-label="我的声音设置"
            aria-haspopup="dialog"
            title={connectionText[connection] + " · " + micStatus}
          >
            <VoiceAvatar
              size={36}
              name={props.selfName}
              speaking={transmitting && (props.microphoneLevel ?? 0) > 0.015}
              level={props.microphoneLevel ?? 0}
            />
            <span className="dock-person-text">
              <strong>{props.selfName}</strong>
              <span>{summary}</span>
              <span className="sr-only">
                {connectionText[connection]}，{micStatus}
              </span>
            </span>
          </button>
          {!props.immersive && props.channel}
          {control("listen")}
          {control("mic")}
          <button
            ref={opener}
            data-audio={sharing ? "sending" : shared ? "receiving" : undefined}
            data-notice={notice}
            data-repeated={notice === summary || undefined}
            className="dock-more"
            type="button"
            onClick={open}
            aria-label="语音设置"
            aria-description={notice}
            title={
              notice
                ? notice + " · 语音设置"
                : sharing
                  ? shareStatus(props.share!) + " · 语音设置"
                  : shared
                    ? "共享音量 · 语音设置"
                    : "语音设置"
            }
            aria-haspopup="dialog"
            aria-expanded={expanded}
            aria-controls={id + "-sheet"}
          >
            <Icon name={sharing || shared ? "tab-audio" : "dots"} size={22} />
          </button>
        </div>
        {p.pushToTalk && capturing && !issue && (
          <PushToTalkButton
            onPress={props.onPushToTalk}
            transmitting={transmitting}
          />
        )}
      </div>
      <dialog
        className="voice-panel__drawer voice-options"
        ref={drawer}
        id={id + "-sheet"}
        aria-labelledby={id + "-heading"}
        onClose={() => {
          props.share?.cancelPending();
          setExpanded(false);
          const origin = returnFocus.current;
          (origin?.getClientRects().length ? origin : opener.current)?.focus({
            preventScroll: true,
          });
          returnFocus.current = null;
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect();
            if (
              e.clientX < r.left ||
              e.clientX > r.right ||
              e.clientY < r.top ||
              e.clientY > r.bottom
            )
              drawer.current?.close();
          }
        }}
      >
        <header>
          <h2 id={id + "-heading"}>
            <Icon name="waveform" size={21} />
            语音设置
          </h2>
          {props.immersive && props.channel}
          <button
            className="dock-more"
            type="button"
            onClick={() => drawer.current?.close()}
            aria-label="收起语音设置"
          >
            <Icon name="x" size={20} />
          </button>
        </header>
        <div className="voice-input-row">
          <strong role="status" data-issue={Boolean(issue) || undefined}>
            {micStatus}
          </strong>
          {capturing && (
            <AudioMeter
              label="我的麦克风输入电平"
              level={props.microphoneLevel ?? 0}
              overloaded={props.microphoneOverloaded ?? false}
            />
          )}
          <button
            type="button"
            className="room-light-action"
            disabled={disabled}
            onClick={props.onToggleMicrophone}
          >
            {micLabel}
          </button>
          {expanded && canResumeInHeader && (
            <button
              type="button"
              className="voice-recover-audio"
              onClick={props.onEnableAudio}
            >
              恢复语音收听
            </button>
          )}
        </div>
        <div className="voice-option-scroll">
          <span className="sr-only" role="status" aria-atomic="true">
            {expanded && props.share && shareStatus(props.share)}
          </span>
          {expanded && !warning && !canResumeInHeader && listeningMessage}
          {props.share && (
            <ShareSettings
              controls={props.share}
              micActive={capturing || pending}
              preferences={p}
              connected={connection === "connected"}
            />
          )}
          <section className="voice-option-group">
            <VoiceModeSelect
              id={id + "-mode"}
              value={p.mode}
              onChange={(mode) => update({ mode })}
            />
            {p.mode === "system" ? (
              <SystemInput processing={props.inputProcessing} />
            ) : (
              <NoiseDial
                preferences={p}
                state={props.noiseState}
                onChange={(noiseLevel) =>
                  update({
                    noiseLevel,
                    ...(noiseLevel > 0 ? { mode: "dialogue" } : {}),
                  })
                }
              />
            )}
            {transmitting &&
              !p.pushToTalk &&
              props.noiseState === "waiting" &&
              p.mode === "dialogue" &&
              (p.noiseLevel ?? 2) >= 2 &&
              props.onApplyNoise && (
                <div className="dock-notice">
                  <span role="status">底噪较大时，可在说话间隙手动切换。</span>
                  <button type="button" onClick={props.onApplyNoise}>
                    立即应用
                  </button>
                </div>
              )}
            {p.mode === "original" && (
              <p>原声不请求回声消除，请戴耳机。系统处理不一定关闭。</p>
            )}
            <VoiceDeviceSelect
              id={id + "-input"}
              value={p.inputDeviceId}
              devices={props.inputDevices}
              onChange={(inputDeviceId) => update({ inputDeviceId })}
            />
            {expanded && captureMessage}
            <AudioLevelControl
              label="我的麦克风发送增益"
              displayLabel="麦克风增益"
              id={id + "-gain"}
              value={gain}
              maximum={200}
              disabled={(!known && !temporary) || savedMute}
              hint={
                savedMute
                  ? "所选设备已静音，请先在声音与设备调高增益"
                  : temporary
                    ? "当前设备未提供标识，增益仅在本次采集有效"
                    : known
                      ? undefined
                      : "识别到具体麦克风后可调节增益"
              }
              onChange={gainChange}
            />
            {props.microphoneOverloaded && (
              <p role="status">输入过强，建议降低增益。</p>
            )}
          </section>
          <section className="voice-option-group">
            <VoiceOutputSelect
              id={id + "-output"}
              value={p.outputDeviceId}
              devices={props.outputDevices}
              onChange={(outputDeviceId) => update({ outputDeviceId })}
            />
            {expanded && warning && listeningMessage}
            <AudioLevelControl
              label="语音总音量"
              id={id + "-volume"}
              value={p.callVolume}
              maximum={100}
              onChange={volumeChange}
            />
            {props.outputOverloaded && (
              <p>混音声音过强，请降低语音总音量或成员音量。</p>
            )}
            <AudioLevelControl
              label="节目音量"
              id={id + "-program"}
              value={p.programVolume}
              maximum={100}
              onChange={(programVolume) => update({ programVolume })}
            />
          </section>
          <section className="voice-option-group">
            <VoiceSwitch
              label="加入频道和开关麦提示音"
              checked={p.soundCues !== false}
              onChange={(soundCues) => update({ soundCues })}
            />
            <VoiceSwitch
              label={p.pushToTalk ? "下次登录自动待命" : "下次登录自动开麦"}
              checked={p.microphoneOnEntry}
              onChange={props.onEntryChange}
            />
            <VoiceSwitch
              label="使用按键说话"
              checked={p.pushToTalk}
              onChange={(pushToTalk) => update({ pushToTalk })}
            />
            {p.pushToTalk && (
              <p>开麦待命后，按住空格或发言按钮说话。切换窗口会松开发言键。</p>
            )}
            <ProgramDucking
              id={id + "-duck"}
              preferences={p}
              onChange={update}
            />
          </section>
          <details className="voice-panel__advanced">
            <summary>
              <Icon name="waveform" size={17} />
              语音诊断
              <Icon name="chevron-down" size={17} />
            </summary>
            <div className="voice-panel__fold">
              <p>{connectionText[connection]} · Opus 96 kbps 目标</p>
              <p>
                {props.channels === 2
                  ? "当前采集：双声道"
                  : props.channels === 1
                    ? "当前采集：单声道"
                    : "采集声道尚未确认"}
              </p>
              <p>不在本机回放自己的麦克风</p>
              {p.mode !== "system" && (
                <InputReport processing={props.inputProcessing} />
              )}
              {!!props.diagnostics?.length && (
                <dl className="voice-panel__diagnostics">
                  {props.diagnostics.map((item) => (
                    <div key={item.label}>
                      <dt>{item.label}</dt>
                      <dd>{item.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </details>
          <SystemAudioHelp />
        </div>
      </dialog>
    </div>
  );
}

function buttonKey({ key, code }: Pick<KeyboardEvent, "key" | "code">) {
  if (key === " ") return "Space";
  if (key === "Enter") return code === "NumpadEnter" ? "NumpadEnter" : "Enter";
  return null;
}

function PushToTalkButton({
  transmitting,
  onPress,
  compact = false,
}: {
  transmitting: boolean;
  onPress: VoicePanelProps["onPushToTalk"];
  compact?: boolean;
}) {
  const held = useRef<PushToTalkSource | null>(null);
  const currentPress = useRef(onPress);
  currentPress.current = onPress;

  function press(source: PushToTalkSource) {
    if (currentPress.current(true, false, source)) held.current = source;
  }
  function release(source: PushToTalkSource | null, regularRelease = false) {
    if (source === null || held.current !== source) return;
    held.current = null;
    currentPress.current(false, regularRelease, source);
  }
  // Enter can remain held when Escape closes the drawer, or the layout
  // switches to desktop. Don't rely solely on keyup reaching the old button.
  useEffect(
    () => () => {
      release(held.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="voice-panel__ptt"
      aria-label={compact ? "按住说话" : "按住说话，松开停止发送"}
      aria-pressed={transmitting}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        press(event.pointerId);
      }}
      onPointerUp={(event) => release(event.pointerId, true)}
      onPointerCancel={(event) => release(event.pointerId)}
      onLostPointerCapture={(event) => release(event.pointerId)}
      onKeyDown={(event) => {
        const source = buttonKey(event);
        if (source && isUnmodifiedPress(event.nativeEvent)) {
          event.preventDefault();
          press(source);
        }
      }}
      onKeyUp={(event) => {
        const source = buttonKey(event);
        if (source) {
          event.preventDefault();
          release(source, true);
        }
      }}
      onBlur={() => release(held.current)}
      onContextMenu={(event) => event.preventDefault()}
    >
      按住说话{!compact && <span>，松开停止发送</span>}
    </button>
  );
}

export function VoiceOutputSelect({
  id,
  value,
  devices,
  onChange,
}: {
  id: string;
  value: string;
  devices: VoicePanelProps["outputDevices"];
  onChange(this: void, value: string): void;
}) {
  const supported = supportsVoiceOutputSelection();
  if (!supported && !value) return null;
  const options = supported
    ? devices.filter(({ deviceId }) => isRememberableMicrophoneDevice(deviceId))
    : [];
  return (
    <div className="voice-field">
      <label htmlFor={id}>通话收听设备</label>
      <div className="voice-select">
        <select
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">系统默认输出</option>
          {value && !options.some((device) => device.deviceId === value) && (
            <option value={value}>之前的设备（暂不可见）</option>
          )}
          {options.map((device, index) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label || `输出设备 ${index + 1}`}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" size={17} />
      </div>
    </div>
  );
}

export function VoiceDeviceSelect({
  id,
  value,
  devices,
  onChange,
}: {
  id: string;
  value: string;
  devices: VoicePanelProps["inputDevices"];
  onChange(this: void, value: string): void;
}) {
  const options = devices.filter(({ deviceId }) =>
    isRememberableMicrophoneDevice(deviceId),
  );
  return (
    <div className="voice-field">
      <label htmlFor={id}>输入设备</label>
      <div className="voice-select">
        <select
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">系统默认麦克风</option>
          {value && !options.some((device) => device.deviceId === value) && (
            <option value={value}>之前的麦克风（当前不可用）</option>
          )}
          {options.map((device, index) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label || `麦克风 ${index + 1}`}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" size={17} />
      </div>
    </div>
  );
}

export function VoiceModeSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: AudioPreferences["mode"];
  onChange(this: void, value: AudioPreferences["mode"]): void;
}) {
  return (
    <div className="voice-field">
      <label htmlFor={id}>麦克风处理模式</label>
      <div className="voice-select">
        <select
          id={id}
          value={value}
          onChange={(event) =>
            onChange(
              event.target.value === "original" ||
                event.target.value === "system"
                ? event.target.value
                : "dialogue",
            )
          }
        >
          <option value="dialogue">对话优先</option>
          <option value="system">系统优先</option>
          <option value="original">原声（建议佩戴耳机）</option>
        </select>
        <Icon name="chevron-down" size={17} />
      </div>
    </div>
  );
}

export function VoiceSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange(this: void, value: boolean): void;
}) {
  return (
    <label className="voice-panel__check">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

type DuckingPreferences = Pick<AudioPreferences, "autoDuck" | "duckPercent">;

export function ProgramDucking({
  id,
  preferences,
  onChange,
}: {
  id: string;
  preferences: DuckingPreferences;
  onChange(this: void, update: Partial<DuckingPreferences>): void;
}) {
  return (
    <>
      <VoiceSwitch
        label="有人发言时自动压低节目"
        checked={preferences.autoDuck}
        onChange={(autoDuck) => onChange({ autoDuck })}
      />
      {preferences.autoDuck && (
        <AudioLevelControl
          id={id}
          label="节目压低幅度"
          value={preferences.duckPercent}
          maximum={100}
          onChange={(duckPercent) => onChange({ duckPercent })}
        />
      )}
    </>
  );
}

export function AudioLevelControl({
  id,
  label,
  displayLabel,
  hint,
  inline = false,
  value,
  maximum,
  disabled = false,
  onChange,
}: {
  id: string;
  label: string;
  displayLabel?: string;
  hint?: string | undefined;
  inline?: boolean;
  value: number;
  maximum: 100 | 200 | 500;
  disabled?: boolean;
  onChange(this: void, value: number): void;
}) {
  const safeValue = Number.isFinite(value)
    ? Math.min(maximum, Math.max(0, value))
    : 100;
  const [editing, setEditing] = useState<string | null>(null);
  const cancelEdit = useRef(false);
  function commit() {
    if (!cancelEdit.current && !disabled && editing?.trim()) {
      const next = Number(editing);
      if (Number.isFinite(next))
        onChange(Math.round(Math.max(0, Math.min(maximum, next))));
    }
    cancelEdit.current = false;
    setEditing(null);
  }
  return (
    <div
      className="voice-level"
      title={hint}
      data-amplified={safeValue > 100}
      data-inline={inline}
      data-disabled={disabled}
    >
      {!inline && <label htmlFor={id}>{displayLabel ?? label}</label>}
      <div
        className="voice-level__rail"
        style={
          {
            "--voice-unity": `${(100 / maximum) * 100}%`,
            "--voice-ratio": `${(safeValue / maximum) * 100}%`,
          } as CSSProperties
        }
      >
        <input
          id={id}
          type="range"
          min={0}
          max={maximum}
          step={1}
          value={safeValue}
          disabled={disabled}
          aria-label={label}
          aria-description={hint}
          aria-valuetext={`${safeValue}%${safeValue > 100 ? "，增益区" : ""}`}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span className="voice-level__track" aria-hidden="true">
          {maximum > 100 && <i className="voice-level__unity" />}
        </span>
      </div>
      <div className="voice-level__readout">
        <input
          type="text"
          inputMode="numeric"
          maxLength={3}
          autoComplete="off"
          disabled={disabled}
          value={editing ?? String(safeValue)}
          aria-label={`精确设置${label}百分比`}
          aria-description={hint}
          title={hint ?? `输入 0 至 ${maximum}，按回车确认`}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            const next = event.target.value;
            if (/^\d{0,3}$/.test(next)) setEditing(next);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              cancelEdit.current = event.key === "Escape";
              event.currentTarget.blur();
            }
          }}
        />
        <span aria-hidden="true">%</span>
      </div>
    </div>
  );
}

export function AudioMeter({
  level,
  label,
  overloaded = false,
}: {
  level: number;
  label: string;
  overloaded?: boolean;
}) {
  const safe = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  return (
    <span
      className="voice-panel__activity"
      data-overloaded={overloaded}
      style={{ "--voice-energy": Math.sqrt(safe) } as CSSProperties}
    >
      <meter
        className="voice-panel__meter sr-only"
        aria-label={label}
        min={0}
        max={1}
        low={0.1}
        high={0.9}
        optimum={0.5}
        value={safe}
      >
        {Math.round(safe * 100)}%
      </meter>
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
    </span>
  );
}

export function SystemAudioHelp() {
  return (
    <details className="voice-panel__system-help">
      <summary>
        <Icon name="info" size={18} />
        <span>声音设置与系统效果</span>
        <Icon name="chevron-down" size={17} />
      </summary>
      <div className="voice-panel__fold">
        <p>
          <strong>收听</strong> 点成员头像可单独调节音量，最高
          500%。此浏览器按账户记忆声音设置。首次登录关麦，之后跟随手动开关的状态。
        </p>
        <p>
          <strong>自动压低</strong>{" "}
          有人发言时，节目音量按设定比例降低，发言结束后恢复。 0% 不降低，100%
          暂时静音。语音音量不变。
        </p>
        <p>
          <strong>音质</strong> 麦克风以 Opus 96 kbps
          为目标，系统优先和对话模式偏重人声，原声模式保留峰值保护。频道共享声音单独传输。
        </p>
        <p>
          <strong>Apple</strong> 开麦后，在 iPhone、iPad 的控制中心或 Mac
          菜单栏的“视频”里查看麦克风模式。网页不能替你选择或确认这些模式。
        </p>
        <p>
          <strong>降噪</strong>{" "}
          想用设备效果，选「系统优先」。对话优先的基础档请求浏览器降噪，轻度至强力会叠加网页降噪，处理不及时时退回基础档。
        </p>
        <p>
          <strong>Android</strong>{" "}
          可在系统设置中选用设备提供的音效。网页使用浏览器支持的回声消除和降噪。
        </p>
        <p>
          <strong>监听与增益</strong>{" "}
          通话中不实时返听自己的麦克风。增益只改变发送音量；即使设为
          0%，也要关麦才能停止采集。放大声音也会放大噪声。
        </p>
        <p>
          <strong>耳机与后台</strong>{" "}
          切换窗口会保持开麦，按键说话则回到待命。系统休眠或收回权限可能中断声音。
        </p>
      </div>
    </details>
  );
}
