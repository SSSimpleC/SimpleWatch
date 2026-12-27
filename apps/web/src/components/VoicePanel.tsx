import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

import { Icon } from "./Prism.js";
import {
  getMicrophoneGain,
  isRememberableMicrophoneDevice,
  withMicrophoneGain,
  type AudioPreferences,
} from "../preferences.js";
import {
  supportsVoiceOutputSelection,
  type VoiceSinkState,
} from "../voice/output-device.js";
import "./voice-panel.css";

export interface VoicePanelParticipant {
  id: string;
  accountId: string | null;
  nickname: string;
  volume: number;
  connected: boolean;
  speaking: boolean;
  muted: boolean;
  level?: number;
}

export interface VoicePanelProps {
  preferences: AudioPreferences;
  onPreferencesChange(next: AudioPreferences): void;
  selfName: string;
  participants: readonly VoicePanelParticipant[];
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
  onPushToTalk(this: void, pressed: boolean): void;
  onParticipantVolumeChange(memberId: string, volume: number): void;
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
  error: "麦克风暂不可用 · 仍可收听",
};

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
      {characters[0]?.toUpperCase() ?? "·"}
    </span>
  );
}

export function VoicePanel(props: VoicePanelProps) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ y: number; pointerId: number } | null>(null);
  const lastVolumes = useRef(new Map<string, number>());
  const { preferences, microphone, connection } = props;
  const capturing = microphone === "armed" || microphone === "transmitting";
  const microphoneDisabled =
    !capturing && connection !== "connected" && microphone !== "requesting";
  // If a concrete device is explicitly selected and still enumerated we can
  // restore its fader before capture. Never apply it to a different live mic.
  const gainDeviceId =
    props.effectiveInputDeviceId ||
    (!capturing &&
    props.inputDevices.some(
      (device) => device.deviceId === preferences.inputDeviceId,
    )
      ? preferences.inputDeviceId
      : "");
  const gainDeviceKnown = isRememberableMicrophoneDevice(gainDeviceId);
  const microphoneAction = capturing
    ? "关闭麦克风"
    : preferences.pushToTalk
      ? "启用按键说话"
      : "打开麦克风";

  useEffect(() => {
    for (const participant of props.participants) {
      if (participant.volume > 0)
        lastVolumes.current.set(participant.id, participant.volume);
    }
    const currentIds = new Set(
      props.participants.map((participant) => participant.id),
    );
    for (const memberId of lastVolumes.current.keys()) {
      if (!currentIds.has(memberId)) lastVolumes.current.delete(memberId);
    }
  }, [props.participants]);

  useEffect(() => {
    const element = drawer.current;
    if (!element || !expanded) return;
    if (!element.open) {
      element.showModal();
      // The first action is now the microphone switch. The safe default
      // for Enter/Space when the drawer opens is always dismissal.
      dismiss.current?.focus({ preventScroll: true });
    }
    const button = opener.current;
    // Theater/fullscreen and narrow viewports share one drawer. Closing the
    // compact surface while it is open must not leave an invisible modal.
    const observer =
      typeof ResizeObserver !== "undefined" && button
        ? new ResizeObserver(() => {
            if (button.getClientRects().length === 0) setExpanded(false);
          })
        : null;
    if (button) observer?.observe(button);
    return () => {
      observer?.disconnect();
      element.close();
      element.style.removeProperty("--sheet-drag");
      drag.current = null;
    };
  }, [expanded]);

  function toggleParticipant(participant: VoicePanelParticipant) {
    const previous = participant.accountId
      ? preferences.participantPreviousVolumes[participant.accountId]
      : undefined;
    const restore = previous ?? lastVolumes.current.get(participant.id) ?? 100;
    props.onParticipantVolumeChange(
      participant.id,
      participant.volume > 0 ? 0 : restore > 0 ? restore : 100,
    );
  }

  const channelLabel =
    props.channels === 2
      ? "当前采集：双声道"
      : props.channels === 1
        ? "当前采集：单声道"
        : "采集声道尚未确认";
  const needsAudioGesture =
    props.output !== "running" && connection === "connected";
  const listenLabel =
    props.output === "awaiting-gesture" ? "启用语音收听" : "恢复语音收听";
  const micLabel = microphone === "requesting" ? "取消开麦" : microphoneAction;
  const outputWarning = sinkWarning[props.sink];
  const micIcon = capturing ? "mic" : "mic-off";

  function compactMic() {
    return (
      <button
        type="button"
        className="voice-panel__compact-mic"
        onClick={props.onToggleMicrophone}
        disabled={microphoneDisabled}
        aria-label={micLabel}
        title={micLabel}
        aria-description={
          capturing
            ? "手动关麦也会取消下次进房自动开启"
            : "此浏览器会记住开关状态，下次进房时恢复"
        }
        aria-pressed={capturing}
      >
        <Icon name={micIcon} size={19} />
        <span>
          {capturing
            ? "关麦"
            : microphone === "requesting"
              ? "取消"
              : preferences.pushToTalk
                ? "待命"
                : "开麦"}
        </span>
      </button>
    );
  }

  function mixerHeader(location: "desktop" | "mobile") {
    return (
      <header className="voice-panel__header">
        <h2 id={`${id}-${location}-title`}>
          <Icon name="waveform" size={21} />
          同场声音
        </h2>
        <div
          className="voice-panel__connection"
          role="status"
          data-state={connection}
        >
          <i aria-hidden="true" />
          <span>
            {location === "mobile" && capturing && connection === "connected"
              ? microphone === "transmitting"
                ? "正在发送"
                : "麦克风待命"
              : connectionText[connection]}
          </span>
        </div>
      </header>
    );
  }

  function mixer(location: "desktop" | "mobile") {
    return (
      <div className="voice-panel__body">
        {location === "desktop" && mixerHeader(location)}
        <section
          className="voice-panel__microphone-quick"
          aria-label="我的麦克风"
        >
          <div className="voice-panel__identity">
            <VoiceAvatar
              name={props.selfName}
              size={38}
              speaking={
                microphone === "transmitting" &&
                (props.microphoneLevel ?? 0) > 0.015
              }
              level={props.microphoneLevel ?? 0}
            />
            <div className="voice-panel__identity-copy">
              <h3>
                {props.selfName} <span>我</span>
              </h3>
              <p className="voice-panel__mic-state" role="status">
                {microphoneText[microphone]}
              </p>
            </div>
            <AudioMeter
              level={props.microphoneLevel ?? 0}
              label="麦克风发送电平"
              overloaded={props.microphoneOverloaded ?? false}
            />
          </div>
          {location === "desktop" && (
            <button
              type="button"
              className="voice-panel__mic-switch"
              disabled={microphoneDisabled}
              aria-pressed={capturing}
              aria-description={
                capturing
                  ? "手动关麦也会取消下次进房自动开启"
                  : "此浏览器会记住开关状态，下次进房时恢复"
              }
              onClick={props.onToggleMicrophone}
            >
              <Icon name={micIcon} size={20} />
              <span>{micLabel}</span>
            </button>
          )}
        </section>
        {(capturing || preferences.microphoneOnEntry) && (
          <div className="voice-panel__entry-policy">
            <VoiceSwitch
              label={
                preferences.pushToTalk ? "下次进房自动待命" : "下次进房自动开麦"
              }
              checked={preferences.microphoneOnEntry}
              onChange={props.onEntryChange}
            />
          </div>
        )}
        {props.restoreBlocked &&
          !capturing &&
          connection === "connected" &&
          preferences.microphoneOnEntry && (
            <p className="voice-panel__hint" role="status">
              暂未恢复麦克风，请手动开启。
            </p>
          )}
        {outputWarning && (
          <div className="voice-panel__output-warning">
            <p role="alert">
              {outputWarning} 已暂停收听，
              {capturing ? "麦克风仍在使用。" : "节目不受影响。"}
            </p>
            <button
              type="button"
              className="voice-panel__resolve"
              onClick={props.onRetryOutput}
            >
              重试收听
            </button>
            <button
              type="button"
              className="voice-panel__resolve"
              onClick={() =>
                props.onPreferencesChange({
                  ...preferences,
                  outputDeviceId: "",
                })
              }
            >
              改用系统默认
            </button>
          </div>
        )}
        {props.error && (
          <p className="voice-panel__error" role="alert">
            {props.error}
          </p>
        )}
        {connection === "other-tab" && props.onTakeover && (
          <button
            type="button"
            className="voice-panel__resolve"
            onClick={props.onTakeover}
          >
            <Icon name="headphones" size={18} />
            在此标签页使用语音
          </button>
        )}
        {(connection === "error" || connection === "idle") && (
          <button
            type="button"
            className="voice-panel__resolve"
            onClick={props.onRetry}
          >
            <Icon name="refresh" size={18} />
            重新连接语音
          </button>
        )}
        {needsAudioGesture && (
          <button
            type="button"
            className="voice-panel__resolve"
            onClick={props.onEnableAudio}
          >
            <Icon name="headphones" size={19} />
            {listenLabel}
          </button>
        )}
        <section className="voice-panel__master" aria-label="语音总音量">
          <label htmlFor={`${id}-${location}-master`}>语音总音量</label>
          <button
            type="button"
            className="voice-panel__round"
            aria-label={
              preferences.callVolume === 0 ? "恢复语音总音量" : "静音所有语音"
            }
            title={
              preferences.callVolume === 0 ? "恢复语音总音量" : "静音所有语音"
            }
            aria-pressed={preferences.callVolume === 0}
            onClick={() =>
              props.onPreferencesChange({
                ...preferences,
                callVolume:
                  preferences.callVolume > 0
                    ? 0
                    : preferences.previousCallVolume,
              })
            }
          >
            <Icon
              name={preferences.callVolume === 0 ? "volume-off" : "volume"}
              size={20}
            />
          </button>
          <AudioLevelControl
            id={`${id}-${location}-master`}
            label="语音总音量"
            inline
            value={preferences.callVolume}
            maximum={100}
            onChange={(callVolume) =>
              props.onPreferencesChange({ ...preferences, callVolume })
            }
          />
          {props.outputOverloaded && (
            <p className="voice-panel__warning" role="status">
              混音声音过强，请降低总音量或个别成员音量。
            </p>
          )}
        </section>
        <section className="voice-panel__self" aria-label="自己的麦克风">
          {props.microphoneError && (
            <p className="voice-panel__error" role="alert">
              {props.microphoneError}
              {!props.microphoneError.includes("收听") &&
                "；收听与影片播放不受影响。"}
            </p>
          )}
          {preferences.pushToTalk && capturing && (
            <PushToTalkButton
              transmitting={microphone === "transmitting"}
              onPress={props.onPushToTalk}
            />
          )}
          <AudioLevelControl
            key={gainDeviceId}
            id={`${id}-${location}-microphone`}
            label="我的麦克风发送增益"
            displayLabel="麦克风增益"
            value={getMicrophoneGain(preferences, gainDeviceId)}
            maximum={200}
            disabled={!gainDeviceKnown}
            hint={gainDeviceKnown ? undefined : "识别到具体麦克风后可调节增益"}
            onChange={(gain) =>
              props.onPreferencesChange(
                withMicrophoneGain(preferences, gain, gainDeviceId),
              )
            }
          />
          {props.microphoneOverloaded && (
            <p className="voice-panel__warning" role="status">
              声音过强，请降低发送增益。
            </p>
          )}
          {capturing && getMicrophoneGain(preferences, gainDeviceId) === 0 && (
            <p className="voice-panel__warning" role="status">
              当前增益为 0%，麦克风仍在采集。
            </p>
          )}
          <VoiceDeviceSelect
            id={`${id}-${location}-input`}
            value={preferences.inputDeviceId}
            devices={props.inputDevices}
            onChange={(inputDeviceId) =>
              props.onPreferencesChange({ ...preferences, inputDeviceId })
            }
          />
          {props.channels && (
            <p className="voice-panel__hint">{channelLabel}</p>
          )}
        </section>
        <section
          className="voice-panel__others"
          aria-label="其他成员的收听音量"
        >
          <div className="voice-panel__section-heading">
            <h3>成员音量</h3>
          </div>
          {props.participants.length === 0 && (
            <p className="voice-panel__empty">
              <Icon name="headphones" size={20} />
              等待其他成员加入
            </p>
          )}
          {props.participants.map((participant) => {
            const muted = participant.volume === 0;
            const active =
              participant.connected &&
              participant.speaking &&
              !participant.muted;
            const muteLabel = muted
              ? `恢复 ${participant.nickname} 声音`
              : `静音 ${participant.nickname}`;
            const resetLabel = `重置 ${participant.nickname} 收听音量为 100%`;
            return (
              <article
                className="voice-panel__channel"
                key={participant.id}
                data-speaking={active}
              >
                <header className="voice-panel__identity">
                  <VoiceAvatar
                    name={participant.nickname}
                    size={36}
                    speaking={active}
                    level={participant.level ?? 0}
                  />
                  <div className="voice-panel__identity-copy">
                    <h3>{participant.nickname}</h3>
                    <span className="voice-panel__participant-state">
                      {muted
                        ? "已静音"
                        : !participant.connected
                          ? "未连语音"
                          : participant.muted
                            ? "对方麦克风关闭"
                            : active
                              ? "正在说话"
                              : "等待发言"}
                    </span>
                  </div>
                  <AudioMeter
                    level={participant.level ?? 0}
                    label={`${participant.nickname} 收听电平`}
                  />
                  <div className="voice-panel__actions">
                    <button
                      type="button"
                      className="voice-panel__round"
                      onClick={() => toggleParticipant(participant)}
                      aria-label={muteLabel}
                      title={muteLabel}
                      aria-pressed={muted}
                    >
                      <Icon name={muted ? "volume-off" : "volume"} size={18} />
                    </button>
                    <button
                      type="button"
                      className="voice-panel__round"
                      onClick={() =>
                        props.onParticipantVolumeChange(participant.id, 100)
                      }
                      aria-label={resetLabel}
                      title={resetLabel}
                    >
                      <Icon name="refresh" size={17} />
                    </button>
                  </div>
                </header>
                <AudioLevelControl
                  id={`${id}-${location}-${participant.id}`}
                  label={`${participant.nickname} 收听音量`}
                  inline
                  value={participant.volume}
                  maximum={500}
                  hint={
                    participant.accountId
                      ? undefined
                      : "此成员的音量仅保留在本次房间"
                  }
                  onChange={(volume) =>
                    props.onParticipantVolumeChange(participant.id, volume)
                  }
                />
              </article>
            );
          })}
        </section>
        <details className="voice-panel__advanced">
          <summary>
            <Icon name="sliders" size={18} />
            <span>声音与设备选项</span>
            <Icon name="chevron-down" size={17} />
          </summary>
          <div className="voice-panel__fold">
            <VoiceOutputSelect
              id={`${id}-${location}-output`}
              value={preferences.outputDeviceId}
              devices={props.outputDevices}
              onChange={(outputDeviceId) =>
                props.onPreferencesChange({ ...preferences, outputDeviceId })
              }
            />
            <VoiceModeSelect
              id={`${id}-${location}-mode`}
              value={preferences.mode}
              onChange={(mode) =>
                props.onPreferencesChange({ ...preferences, mode })
              }
            />
            {preferences.mode === "original" && (
              <p className="voice-panel__hint">
                原声模式会请求关闭降噪、回声消除和自动增益，系统处理不一定关闭。
              </p>
            )}
            <VoiceSwitch
              label="使用按键说话"
              checked={preferences.pushToTalk}
              onChange={(pushToTalk) =>
                props.onPreferencesChange({ ...preferences, pushToTalk })
              }
            />
            {preferences.pushToTalk && (
              <p className="voice-panel__hint">
                启用后按住空格或说话按钮发言。待命时麦克风仍在使用。
              </p>
            )}
            <ProgramDucking
              id={`${id}-${location}-duck`}
              preferences={preferences}
              onChange={(update) =>
                props.onPreferencesChange({ ...preferences, ...update })
              }
            />
            <AudioLevelControl
              id={`${id}-${location}-program`}
              label="节目音量"
              value={preferences.programVolume}
              maximum={100}
              onChange={(programVolume) =>
                props.onPreferencesChange({ ...preferences, programVolume })
              }
            />
            <SystemAudioHelp />
          </div>
        </details>
        <details className="voice-panel__advanced">
          <summary>
            <Icon name="activity" size={18} />
            <span>语音诊断</span>
            <Icon name="chevron-down" size={17} />
          </summary>
          <div className="voice-panel__fold">
            <p className="voice-panel__hint">
              Opus · 96 kbps 目标，实际码率随内容和网络变化。
              {!props.channels ? channelLabel : ""}
            </p>
            {props.diagnostics?.length ? (
              <dl className="voice-panel__diagnostics">
                {props.diagnostics.map((item) => (
                  <div key={item.label}>
                    <dt>{item.label}</dt>
                    <dd>{item.value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="voice-panel__hint">尚未收到语音统计。</p>
            )}
          </div>
        </details>
      </div>
    );
  }

  return (
    <div className="voice-panel">
      <section
        className="voice-panel__desktop"
        aria-labelledby={`${id}-desktop-title`}
      >
        {mixer("desktop")}
      </section>
      <div
        className="voice-panel__compact"
        role="group"
        aria-label="语音快捷操作"
      >
        <button
          ref={opener}
          className="voice-panel__open"
          type="button"
          onClick={(event) => {
            // WebKit doesn't focus a button on pointer activation. Give
            // showModal a visible return target for all dismissal paths.
            event.currentTarget.focus({ preventScroll: true });
            setExpanded(true);
          }}
          aria-haspopup="dialog"
          aria-expanded={expanded}
          aria-controls={`${id}-sheet`}
        >
          <Icon name="waveform" size={21} />
          <span>
            <strong>同场声音</strong>
            <span data-state={connection}>
              {props.microphoneError
                ? "麦克风不可用"
                : outputWarning
                  ? capturing
                    ? "收听中断 · 麦开"
                    : "收听中断"
                  : capturing
                    ? microphone === "transmitting"
                      ? "正在发送"
                      : "按键待命"
                    : connection === "connected"
                      ? `语音 ${preferences.callVolume}%`
                      : connectionText[connection]}
            </span>
          </span>
          <Icon
            name="chevron-down"
            size={16}
            className="voice-panel__expand-icon"
          />
        </button>
        {needsAudioGesture && (
          <button
            type="button"
            className="voice-panel__compact-enable"
            aria-label={listenLabel}
            title={listenLabel}
            onClick={props.onEnableAudio}
          >
            <Icon name="headphones" size={18} />
            <span>听语音</span>
          </button>
        )}
        {preferences.pushToTalk && capturing && (
          <PushToTalkButton
            transmitting={microphone === "transmitting"}
            onPress={props.onPushToTalk}
            compact
          />
        )}
        {compactMic()}
      </div>
      <dialog
        ref={drawer}
        id={`${id}-sheet`}
        className="voice-panel__drawer"
        aria-labelledby={`${id}-mobile-title`}
        onClose={(event) => {
          if (!event.currentTarget.open) setExpanded(false);
        }}
        onCancel={() => setExpanded(false)}
        onClick={(event) => {
          if (event.target === drawer.current) setExpanded(false);
        }}
      >
        <div className="voice-panel__drawer-inner">
          <div className="voice-panel__sheet-bar">
            {mixerHeader("mobile")}
            <div
              aria-hidden="true"
              className="voice-panel__grab"
              onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                drag.current = { y: event.clientY, pointerId: event.pointerId };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (drag.current?.pointerId !== event.pointerId) return;
                const offset = Math.max(0, event.clientY - drag.current.y);
                drawer.current?.style.setProperty(
                  "--sheet-drag",
                  `${offset * 0.78}px`,
                );
              }}
              onPointerUp={(event) => {
                if (event.pointerId !== drag.current?.pointerId) return;
                if (event.clientY - drag.current.y > 72) setExpanded(false);
              }}
              onLostPointerCapture={() => {
                drag.current = null;
                drawer.current?.style.removeProperty("--sheet-drag");
              }}
            />
            {expanded && compactMic()}
            <button
              ref={dismiss}
              type="button"
              className="voice-panel__close voice-panel__round"
              aria-label="收起语音设置"
              onClick={() => setExpanded(false)}
            >
              <Icon name="x" size={20} />
            </button>
          </div>
          {expanded && (
            <div className="voice-panel__sheet-scroll">{mixer("mobile")}</div>
          )}
        </div>
      </dialog>
    </div>
  );
}

function PushToTalkButton({
  transmitting,
  onPress,
  compact = false,
}: {
  transmitting: boolean;
  onPress(this: void, pressed: boolean): void;
  compact?: boolean;
}) {
  const held = useRef(false);
  const currentPress = useRef(onPress);
  currentPress.current = onPress;

  function update(pressed: boolean) {
    if (held.current === pressed) return;
    held.current = pressed;
    currentPress.current(pressed);
  }
  // Enter can remain held when Escape closes the drawer, or the layout
  // switches to desktop. Don't rely solely on keyup reaching the old button.
  useEffect(
    () => () => {
      if (held.current) currentPress.current(false);
      held.current = false;
    },
    [],
  );
  return (
    <button
      type="button"
      className="voice-panel__ptt"
      aria-pressed={transmitting}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        update(true);
      }}
      onPointerUp={() => update(false)}
      onPointerCancel={() => update(false)}
      onLostPointerCapture={() => update(false)}
      onKeyDown={(event) => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) update(true);
        }
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          update(false);
        }
      }}
      onBlur={() => update(false)}
      onContextMenu={(event) => event.preventDefault()}
    >
      {compact ? "按住说话" : "按住说话，松开停止发送"}
    </button>
  );
}

const sinkWarning: Partial<Record<VoiceSinkState, string>> = {
  denied: "没有收听设备的访问权限。",
  unsupported: "本浏览器无法单独指定收听设备。",
  unavailable: "收听设备已断开。",
  failed: "无法切换收听设备。",
};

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
              event.target.value === "original" ? "original" : "dialogue",
            )
          }
        >
          <option value="dialogue">对话优先（降噪）</option>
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

function AudioMeter({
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
          <strong>收听</strong> 在「同场声音」调节成员音量，最高
          500%。此浏览器按账户记忆声音设置。首次进房关麦，之后跟随手动开关的状态。
        </p>
        <p>
          <strong>自动压低</strong>{" "}
          有人发言时，节目音量按设定比例降低，发言结束后恢复。 0% 不降低，100%
          暂时静音。语音音量不变。
        </p>
        <p>
          <strong>音质</strong>{" "}
          对话模式优先降低回声和噪声，原声模式保留峰值保护。两种模式都以 Opus 96
          kbps 为目标，设备不支持双声道时使用单声道。
        </p>
        <p>
          <strong>Apple</strong>{" "}
          开麦后，可在控制中心查看“自动”“宽谱”或“语音突显”。可用选项取决于设备和浏览器，网页不能替你选择或确认这些模式。
        </p>
        <p>
          <strong>Android</strong>{" "}
          可在系统设置中选用设备提供的音效。网页使用浏览器支持的回声消除和降噪。
        </p>
        <p>
          <strong>监听与增益</strong>{" "}
          不在本机回放自己的麦克风。增益只改变发送音量；即使设为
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
