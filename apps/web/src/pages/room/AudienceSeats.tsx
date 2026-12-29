import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RoomSnapshot, RoomSignal } from "@simplewatch/contracts";
import type { OnlineMember } from "../../use-online-members.js";
import { Icon } from "../../components/Prism.js";
import { followStripControl } from "../../components/strip-flyout.js";
import {
  AudioLevelControl,
  VoiceAvatar,
  SharedLevel,
  type ShareControls,
} from "../../components/VoicePanel.js";
import type { AudioPreferences } from "../../preferences.js";
import type { VoiceDiagnostics, VoiceSessionState } from "../../voice/types.js";
import { SeatIndicators, seatStatus } from "./SeatIndicators.js";
import "./audience-seats.css";

type Member = RoomSnapshot["members"][number];

// Only a real room member can be removed or send playback reports. An
// online person without a seat has an account mixer but no screening id.
type Person = Member & { hasSeat: boolean; present: boolean; inVoice: boolean };
export function audiencePeople(
  seats: readonly Member[],
  self: string | null,
  online: readonly OnlineMember[],
  voice: VoiceSessionState,
  managing: boolean,
) {
  const people: Person[] = [];
  const known = new Set<string>();
  const speakingChannel = new Map(
    (voice.connection === "connected" ? voice.participants : [])
      .filter((p) => p.connected && p.accountId)
      .map((p) => [p.accountId, p]),
  );
  for (const seat of seats) {
    const inVoice =
      seat.id === self
        ? voice.connection === "connected"
        : !!seat.accountId && speakingChannel.has(seat.accountId);
    const present =
      seat.online ||
      seat.id === self ||
      inVoice ||
      online.some((m) => m.accountId === seat.accountId);
    if (!present && !managing) continue;
    if (seat.accountId) known.add(seat.accountId);
    people.push({ ...seat, hasSeat: true, present, inVoice });
  }
  for (const { accountId, nickname } of [
    ...online,
    ...speakingChannel.values(),
  ]) {
    if (!accountId || known.has(accountId)) continue;
    known.add(accountId);
    people.push({
      accountId,
      nickname,
      id: "online-" + accountId,
      role: "member",
      online: false,
      hasSeat: false,
      present: true,
      inVoice: speakingChannel.has(accountId),
    });
  }
  return people;
}

interface AudienceSeatsProps {
  share?: ShareControls | undefined;
  signals?: ReadonlyMap<string, RoomSignal["quality"]>;
  members: readonly Member[];
  memberId: string | null;
  isHost: boolean;
  online: readonly OnlineMember[];
  onAccountVolumeChange(this: void, id: string, value: number): void;
  managingSeats: boolean;
  onManage(this: void): void;
  onRemove(this: void, id: string): void;
  immersive: boolean;
  compact?: boolean;
  voice: VoiceSessionState;
  diagnostics: VoiceDiagnostics | null;
  clockRttMs: number | null;
  liveRttMs: number | null;
  preferences: AudioPreferences;
  transientVolumes: Readonly<Record<string, number>>;
  onParticipantVolumeChange(this: void, id: string, value: number): void;
}

export function AudienceSeats({
  share,
  signals,
  members: screening,
  memberId,
  isHost,
  online,
  onAccountVolumeChange,
  managingSeats,
  onManage,
  onRemove,
  immersive,
  compact = false,
  voice,
  diagnostics,
  clockRttMs,
  liveRttMs,
  preferences,
  transientVolumes,
  onParticipantVolumeChange,
}: AudienceSeatsProps) {
  const members = audiencePeople(
    screening,
    memberId,
    online,
    voice,
    managingSeats,
  );
  const [expanded, setExpanded] = useState(false);
  const docked = immersive;
  const [selected, setSelected] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const count = members.length;
  useLayoutEffect(() => {
    const list = root.current?.querySelector<HTMLOListElement>(".seat-list");
    if (
      !list ||
      docked ||
      compact ||
      !count ||
      typeof ResizeObserver === "undefined"
    )
      return;
    const fit = () => {
      const step = Math.floor((list.clientHeight - 8) / count);
      const density =
        step < 43
          ? "pairs"
          : step < 57
            ? "avatars"
            : step < 68
              ? "tight"
              : "normal";
      if (list.dataset.density !== density) list.dataset.density = density;
    };
    fit();
    const measure = new ResizeObserver(fit);
    measure.observe(list);
    return () => {
      measure.disconnect();
      delete list.dataset.density;
    };
  }, [docked, compact, count]);
  const launcher = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const guestVolumes = useRef(new Map<string, number>());
  const active = !managingSeats && members.find((m) => m.id === selected);
  const activeId = active ? active.id : null;
  const opened = docked && expanded;
  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = root.current?.querySelector<HTMLElement>(".seat-mixer");
    if (activeId && button && panel) return followStripControl(button, panel);
  }, [activeId, opened]);
  useLayoutEffect(() => {
    if (opened) heading.current?.focus({ preventScroll: true });
  }, [opened]);
  useLayoutEffect(() => {
    setSelected(null);
    setExpanded(false);
  }, [immersive, docked, compact]);
  useEffect(() => {
    if (!activeId) setSelected(null);
    for (const id of guestVolumes.current.keys())
      if (!members.some((m) => m.id === id && !m.accountId))
        guestVolumes.current.delete(id);
  }, [activeId, members]);

  function dismiss() {
    setSelected(null);
    trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!activeId && !opened) return;
    const outside = (event: Event) => {
      if (
        event.target instanceof Node &&
        !root.current?.contains(event.target)
      ) {
        setSelected(null);
        setExpanded(false);
      }
    };
    const focusOutside = (event: FocusEvent) => {
      if (
        event.target instanceof Element &&
        event.target.matches(":focus-visible")
      )
        outside(event);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (activeId) dismiss();
      else {
        setExpanded(false);
        launcher.current?.focus({ preventScroll: true });
      }
    };
    // Let the target receive its click before dismissing: collapsing the
    // in-flow mixer sooner would move the microphone out from under a tap.
    document.addEventListener("click", outside);
    document.addEventListener("focusin", focusOutside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("focusin", focusOutside);
      document.removeEventListener("keydown", escape);
    };
  }, [activeId, opened]);

  function volumeFor(m: Member) {
    return (
      (m.accountId
        ? preferences.participantVolumes[m.accountId]
        : transientVolumes[`member:${m.id}`]) ?? 100
    );
  }

  function change(m: Person, volume: number) {
    if (!m.hasSeat && m.accountId)
      return onAccountVolumeChange(m.accountId, volume);
    if (!m.accountId) {
      const last = volume || volumeFor(m);
      if (last > 0) guestVolumes.current.set(m.id, last);
    }
    onParticipantVolumeChange(m.id, volume);
  }

  const seats = members.map((member) => {
    const self = member.id === memberId;
    const participant = voice.participants.find((entry) =>
      member.accountId
        ? entry.accountId === member.accountId
        : entry.memberId === member.id,
    );
    const status = seatStatus({
      roomQuality: signals?.get(member.id),
      online: member.online,
      self,
      participant,
      voice,
      diagnostics,
      clockRttMs,
      liveRttMs,
    });
    const extra =
      !member.online && member.present
        ? member.inVoice
          ? "仅在语音频道"
          : "在线 · 未在放映室"
        : "";
    return {
      member,
      self,
      participant,
      status: extra
        ? {
            ...status,
            detail: [extra, status.detail.replace(/^观影离线( · )?/, "")]
              .filter(Boolean)
              .join(" · "),
          }
        : status,
    };
  });
  const activeStatus = seats.find((s) => s.member.id === activeId)?.status;
  const roster = (
    <>
      <header className="room-section-heading">
        <h2 id="room-audience-heading" ref={heading} tabIndex={-1}>
          <Icon name="users" size={20} />
          <span>同场观众</span>
        </h2>
        <div className="room-seat-actions">
          {isHost && screening.length > 1 && (
            <button
              type="button"
              className="room-light-action room-manage-seats"
              aria-pressed={managingSeats}
              aria-controls="room-seat-list"
              aria-label={managingSeats ? "完成成员管理" : "管理同场成员"}
              onClick={onManage}
            >
              <Icon name={managingSeats ? "check" : "sliders"} size={18} />
              <span>{managingSeats ? "完成" : "管理"}</span>
            </button>
          )}
        </div>
      </header>
      <ol
        className="seat-list"
        id="room-seat-list"
        style={{ "--people": Math.max(count, 1) } as React.CSSProperties}
      >
        {seats.map(({ member, self, participant, status }) => {
          const locallyMuted = !self && volumeFor(member) === 0;
          const sharing = self
            ? voice.audioShare === "live"
            : !!participant?.sharingAudio;
          const speaking =
            status.mic &&
            (self ? voice.inputLevel > 0.015 : Boolean(participant?.speaking));
          const avatar = (
            <span className="room-avatar">
              <VoiceAvatar
                name={member.nickname}
                size={38}
                speaking={speaking}
                level={self ? voice.inputLevel : (participant?.level ?? 0)}
              />
              <SeatIndicators {...status} />
              {sharing && (
                <span aria-hidden="true" className="channel-note">
                  <Icon name="tab-audio" size={12} />
                </span>
              )}
            </span>
          );
          return (
            <li
              key={member.id}
              data-online={member.present}
              data-screening={member.online}
              data-voice={member.inVoice}
              data-speaking={speaking}
              data-self={self}
              title={[
                member.nickname,
                self && "我",
                member.role === "host" && "主持",
                member.present ? (speaking ? "发言中" : "在线") : "离线",
                status.detail,
                sharing && "共享声音中",
                locallyMuted && "我已将其静音",
                !self && !managingSeats && `收听音量 ${volumeFor(member)}%`,
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              {managingSeats ? (
                avatar
              ) : (
                <button
                  type="button"
                  aria-expanded={activeId === member.id}
                  aria-haspopup="dialog"
                  aria-controls={
                    activeId === member.id ? "room-seat-mixer" : undefined
                  }
                  aria-label={
                    self
                      ? "查看我的网络状态"
                      : `调节 ${member.nickname} 收听音量`
                  }
                  aria-describedby={`seat-${member.id}`}
                  className={self ? "seat-network-trigger" : "seat-mix-trigger"}
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setSelected(activeId === member.id ? null : member.id);
                  }}
                >
                  {avatar}
                </button>
              )}
              <strong className="room-seat-name" id={`seat-${member.id}`}>
                {locallyMuted && (
                  <span className="seat-local-mute" aria-hidden="true">
                    <Icon name="volume-off" size={14} />
                  </span>
                )}
                {member.nickname}
                <span className="sr-only">
                  {self ? "，我" : ""}
                  {member.role === "host" ? "，主持" : ""}
                  {member.present ? (speaking ? "，发言中" : "") : "，离线"}，
                  {status.detail}
                  {sharing ? "，共享声音中" : ""}
                  {locallyMuted ? "，我已将其静音" : ""}
                </span>
              </strong>
              {isHost && member.hasSeat && !self && managingSeats && (
                <button
                  type="button"
                  className="room-remove"
                  title={`移出 ${member.nickname}`}
                  aria-label={`移出 ${member.nickname}`}
                  aria-haspopup="dialog"
                  onClick={() => onRemove(member.id)}
                >
                  <span aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {active && activeStatus && (
        <SeatMixer
          key={active.id}
          member={active}
          self={active.id === memberId}
          detail={activeStatus.detail}
          volume={volumeFor(active)}
          previous={
            active.accountId
              ? preferences.participantPreviousVolumes[active.accountId]
              : guestVolumes.current.get(active.id)
          }
          onChange={(value) => change(active, value)}
          onDismiss={dismiss}
          sharedLevel={
            active.accountId &&
            share?.senders.some((p) => p.accountId === active.accountId) ? (
              <SharedLevel
                account={active.accountId}
                controls={share}
                name={active.nickname}
                preferences={preferences}
              />
            ) : null
          }
        />
      )}
    </>
  );

  return (
    <section
      ref={root}
      className={docked ? "room-seat-dock" : "room-roster"}
      data-count={members.length}
      aria-label="同场观众"
    >
      {docked ? (
        <>
          <button
            type="button"
            className="seat-dock-toggle"
            ref={launcher}
            aria-expanded={opened}
            aria-haspopup="dialog"
            aria-label={opened ? "收起同场观众" : "展开同场观众"}
            onClick={() => {
              setSelected(null);
              setExpanded(!opened);
            }}
          >
            <Icon name="users" size={17} /> {members.length}
            <Icon name={opened ? "chevron-up" : "chevron-down"} size={15} />
          </button>
          {opened && (
            <dialog
              open
              className="seat-dock-content"
              aria-labelledby="room-audience-heading"
            >
              {roster}
            </dialog>
          )}
        </>
      ) : (
        roster
      )}
    </section>
  );
}

export function SeatMixer({
  sharedLevel,
  member,
  self = false,
  detail,
  volume,
  previous,
  onChange,
  onDismiss,
}: {
  sharedLevel?: React.ReactNode;
  member: Member;
  self?: boolean;
  detail: string;
  volume: number;
  previous: number | undefined;
  onChange(this: void, value: number): void;
  onDismiss(this: void): void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const current = panel.current;
    current
      ?.querySelector<HTMLElement>(self ? "button" : 'input[type="range"]')
      ?.focus({ preventScroll: true });
    if (!current) return;
    const menu = current.closest<HTMLElement>(".seat-dock-content");
    if (menu) {
      // Only scroll the short-screen menu, never the page behind the video.
      const overflow =
        current.getBoundingClientRect().bottom -
        menu.getBoundingClientRect().bottom;
      if (overflow > 0) menu.scrollTop += overflow + 12;
    } else if (window.getComputedStyle(current).position !== "absolute") {
      current.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [self]);
  const { nickname } = member;
  const muted = volume === 0;
  const muteLabel = muted ? `恢复 ${nickname} 声音` : `静音 ${nickname}`;
  const resetLabel = `重置 ${nickname} 收听音量为 100%`;
  return (
    <div
      className="seat-mixer"
      ref={panel}
      id="room-seat-mixer"
      role="dialog"
      aria-label={self ? "我的网络状态" : `${nickname} 收听音量`}
      aria-describedby="seat-link-detail"
    >
      <div className="seat-mixer-row">
        <div className="seat-mixer-title">
          <strong>{self ? "我的网络" : nickname}</strong>
          {!self && (muted || !member.accountId) && (
            <span>{muted ? "已静音" : "音量仅本场有效"}</span>
          )}
        </div>
        {!self && (
          <>
            <button
              type="button"
              aria-label={muteLabel}
              title={muteLabel}
              aria-pressed={muted}
              onClick={() =>
                onChange(
                  muted ? (previous && previous > 0 ? previous : 100) : 0,
                )
              }
            >
              <Icon name={muted ? "volume-off" : "volume"} size={19} />
            </button>
            <button
              type="button"
              aria-label={resetLabel}
              title={resetLabel}
              onClick={() => onChange(100)}
            >
              <Icon name="refresh" size={17} />
            </button>
          </>
        )}
        <button
          type="button"
          aria-label={self ? "关闭我的网络状态" : "关闭收听音量"}
          title="关闭"
          onClick={onDismiss}
        >
          <Icon name="x" size={18} />
        </button>
      </div>
      <div id="seat-link-detail" className="seat-link-detail">
        {detail}
      </div>
      {!self && (
        <AudioLevelControl
          id="seat-volume"
          label={`${nickname} 收听音量`}
          inline
          value={volume}
          maximum={500}
          hint={member.accountId ? undefined : "此成员的音量仅保留在本次房间"}
          onChange={onChange}
        />
      )}
      {sharedLevel}
    </div>
  );
}
