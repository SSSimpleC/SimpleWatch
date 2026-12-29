import { useId, useLayoutEffect, useRef, useState } from "react";
import type { VoiceSessionState } from "../voice/types.js";
import type { OnlineMember } from "../use-online-members.js";
import {
  getMicrophoneGain,
  isRememberableMicrophoneDevice,
} from "../preferences.js";
import { MemberActions, type RemoveVoice } from "./MemberActions.js";
import { Icon } from "./Prism.js";
import {
  AudioLevelControl,
  ShareStop,
  SharedLevel,
  VoiceAvatar,
  VoicePanel,
  microphonePresentation,
  type VoicePanelProps,
} from "./VoicePanel.js";
import "./channel-dock.css";

export interface ChannelDockProps {
  online: readonly OnlineMember[];
  accountId: string | null;
  panel: VoicePanelProps;
  state: VoiceSessionState;
  joined: boolean;
  onJoin(this: void): void;
  onLeave(this: void): void;
  onRemoveVoice?: RemoveVoice;
  onParticipantVolumeChange(this: void, memberId: string, value: number): void;
}

function members({
  panel,
  state,
  joined,
  online,
  accountId,
}: ChannelDockProps) {
  const connected = joined && state.connection === "connected";
  const device = state.activeInputDeviceId;
  const gain =
    device && isRememberableMicrophoneDevice(device)
      ? getMicrophoneGain(panel.preferences, device)
      : (state.temporaryMicGain ?? 100);
  const self = microphonePresentation(
    state.microphone,
    state.microphoneIssue,
    gain,
  );
  const mic =
    connected &&
    state.microphone === "transmitting" &&
    state.localMicrophoneEnabled &&
    !self.issue &&
    !self.mutedInput;
  const others = new Map(
    online
      .filter((p) => p.accountId !== accountId)
      .map((p) => [p.accountId, p.nickname]),
  );
  const voices = new Map(
    (connected ? state.participants : [])
      .filter((p) => p.connected)
      .map((p) => [p.accountId ?? p.memberId, p]),
  );
  for (const [id, p] of voices)
    if (id !== accountId) others.set(id, p.nickname);
  return [
    {
      id: null,
      identity: undefined,
      name: panel.selfName,
      connected,
      mic,
      sharing: state.audioShare === "live",
      detail: connected
        ? self.micStatus
        : joined
          ? "语音尚未连接"
          : "已退出语音",
      speaking: mic && state.inputLevel > 0.015,
      level: state.inputLevel,
      volume: 100,
      previous: 100,
    },
    ...Array.from(others, ([id, name]) => {
      const p = voices.get(id);
      const mic = !!(p?.microphoneEnabled && !p.muted);
      const key = p && !p.accountId ? "member:" + id : id;
      return {
        id,
        name,
        identity: p?.identity,
        connected: !!p,
        sharing: !!p?.sharingAudio,
        mic,
        detail: p ? "" : connected ? "在线 · 未连接语音" : "在线",
        speaking: mic && !!p?.speaking,
        level: p?.level ?? 0,
        volume: panel.preferences.participantVolumes[key] ?? 100,
        previous: panel.preferences.participantPreviousVolumes[key] || 100,
      };
    }),
  ];
}

type Person = ReturnType<typeof members>[number];

function status(person: Person) {
  const mic = person.speaking
    ? "发言中"
    : person.detail || (person.mic ? "已开麦" : "已关麦");
  return [
    mic,
    person.sharing && "共享声音中",
    person.volume === 0 && "人声已静音",
  ]
    .filter(Boolean)
    .join(" · ");
}

function Portrait({ person }: { person: Person }) {
  return (
    <span className="channel-portrait" aria-hidden="true">
      <VoiceAvatar
        name={person.name}
        size={32}
        speaking={person.speaking}
        level={person.level}
      />
      <span className="channel-mic" data-on={person.mic}>
        <Icon
          name={
            !person.connected
              ? "headphones-off"
              : person.mic
                ? "mic"
                : "mic-off"
          }
          size={12}
        />
      </span>
      {person.sharing && (
        <span className="channel-note">
          <Icon name="tab-audio" size={12} />
        </span>
      )}
      {person.volume === 0 && (
        <span className="channel-muted">
          <Icon name="volume-off" size={12} />
        </span>
      )}
    </span>
  );
}

export function MembershipButton({
  joined,
  onLeave,
  onJoin,
}: Pick<ChannelDockProps, "joined" | "onLeave" | "onJoin">) {
  const label = joined ? "退出语音频道" : "加入语音频道";
  return (
    <button
      className="channel-membership"
      type="button"
      data-joined={joined}
      aria-label={label}
      title={label}
      onClick={joined ? onLeave : onJoin}
    >
      <Icon name={joined ? "hangup" : "headphones"} size={21} />
      <span>{label}</span>
    </button>
  );
}

function MemberList({
  people,
  target,
  props,
  dismiss,
}: {
  people: Person[];
  target: string;
  props: ChannelDockProps;
  dismiss(this: void): void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const sheet = dialog.current;
    if (!sheet) return;
    sheet.showModal();
    const slider = sheet.querySelector<HTMLInputElement>(
      '[data-target] input[type="range"]',
    );
    slider?.focus({ preventScroll: true });
    slider?.scrollIntoView({ block: "nearest" });
    return () => sheet.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="channel-members"
      aria-label={props.joined ? "语音频道成员" : "在线成员"}
      onClose={(event) => {
        if (!event.currentTarget.open) dismiss();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        )
          dialog.current?.close();
      }}
    >
      <header>
        <Icon name="waveform" />
        <h2>{props.joined ? "语音频道" : "在线成员"}</h2>
        <button
          type="button"
          aria-label="关闭语音频道成员"
          onClick={() => dialog.current?.close()}
        >
          <Icon name="x" />
        </button>
      </header>
      <div className="channel-list">
        {people
          .filter((person) => person.id === target)
          .map((person, index) => {
            const { name, id: memberId, volume } = person;
            const muted = volume === 0;
            const muteLabel = person.sharing
              ? `${muted ? "恢复" : "静音"} ${name} 的人声`
              : muted
                ? `恢复 ${name} 声音`
                : `静音 ${name}`;
            const change = (value: number) => {
              if (memberId !== null)
                props.onParticipantVolumeChange(memberId, value);
            };
            return (
              <section
                className="channel-member"
                key={memberId ?? "self"}
                data-target={
                  (memberId !== null && memberId === target) || undefined
                }
              >
                <div className="channel-member-row">
                  <Portrait person={person} />
                  <div>
                    <strong>
                      {name}
                      {memberId === null && "（我）"}
                    </strong>
                    <span>{status(person)}</span>
                  </div>
                  {memberId !== null && (
                    <>
                      <button
                        type="button"
                        aria-label={muteLabel}
                        title={muteLabel}
                        aria-pressed={muted}
                        onClick={() => change(muted ? person.previous : 0)}
                      >
                        <Icon
                          name={muted ? "volume-off" : "volume"}
                          size={19}
                        />
                      </button>
                      <button
                        type="button"
                        aria-label={`重置 ${name} 收听音量为 100%`}
                        title="重置到 100%"
                        onClick={() => change(100)}
                      >
                        <Icon name="refresh" size={17} />
                      </button>
                    </>
                  )}
                </div>
                {memberId !== null && (
                  <AudioLevelControl
                    inline
                    id={id + "-" + index}
                    label={
                      person.sharing ? `${name} 的人声音量` : `${name} 收听音量`
                    }
                    value={volume}
                    maximum={500}
                    onChange={change}
                  />
                )}
                {memberId !== null && person.sharing && props.panel.share && (
                  <SharedLevel
                    name={name}
                    account={memberId}
                    controls={props.panel.share}
                    preferences={props.panel.preferences}
                  />
                )}
                <MemberActions
                  name={name}
                  account={memberId}
                  identity={person.identity}
                  removeVoice={props.onRemoveVoice}
                />
              </section>
            );
          })}
      </div>
    </dialog>
  );
}

/** The screening room has its own local controls and viewer seats. */
function ChannelPeers(props: ChannelDockProps) {
  const [selection, select] = useState<string>();
  const people = members(props);
  useLayoutEffect(() => {
    if (selection && !people.some((person) => person.id === selection))
      select(undefined);
  }, [people, selection]);
  return (
    <>
      <span
        className="channel-attendance"
        aria-label={`${people.length} 人在线`}
      >
        <Icon name="users" size={17} />
        {people.length}
        <span> 在线</span>
      </span>
      {people.length > 1 && (
        <div className="channel-portraits">
          {people.slice(1).map((person) => (
            <button
              type="button"
              className="channel-avatar"
              key={person.id}
              aria-haspopup="dialog"
              aria-label={`调节 ${person.name} 收听音量`}
              aria-description={status(person)}
              title={`${person.name} · ${status(person)} · 收听音量 ${person.volume}%`}
              onClick={() => select(person.id ?? undefined)}
            >
              <Portrait person={person} />
            </button>
          ))}
        </div>
      )}
      {selection !== undefined && (
        <MemberList
          people={people}
          target={selection}
          props={props}
          dismiss={() => select(undefined)}
        />
      )}
    </>
  );
}

export function ChannelDock(props: ChannelDockProps) {
  const dock = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = dock.current;
    if (!element) return;
    const style = document.documentElement.style;
    const viewport = window.visualViewport;
    const measure = () => {
      style.setProperty("--channel-dock-height", element.offsetHeight + "px");
      // On iPad the software keyboard can change the visible bottom without
      // sending a layout resize. Do not chase pinch zoom or move other routes.
      if (viewport && viewport.scale === 1 && viewport.height > 0) {
        style.setProperty(
          "--lobby-height",
          Math.min(window.innerHeight, viewport.height) + "px",
        );
      } else style.removeProperty("--lobby-height");
    };
    measure();
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    window.addEventListener("resize", measure);
    viewport?.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      viewport?.removeEventListener("resize", measure);
      style.removeProperty("--lobby-height");
      style.removeProperty("--channel-dock-height");
    };
  }, []);
  return (
    <aside className="channel-dock" aria-label="语音频道" ref={dock}>
      <ShareStop controls={props.panel.share} />
      <div className="channel-console glass" data-joined={props.joined}>
        <div className="channel-roster">
          <ChannelPeers {...props} />
        </div>
        {props.joined && <VoicePanel {...props.panel} />}
        <MembershipButton {...props} />
      </div>
    </aside>
  );
}
