import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { ApiError, openScreenRequest, type AccountSession } from "../api.js";
import { confirmAction } from "../components/ConfirmAction.js";
import { Brand, FilmLeader, Icon } from "../components/Prism.js";
import { LocalVoiceCheck } from "../components/LocalVoiceCheck.js";
import {
  AudioLevelControl,
  ProgramDucking,
  SystemAudioHelp,
  VoiceAvatar,
  VoiceDeviceSelect,
  VoiceOutputSelect,
  VoiceModeSelect,
  NoiseDial,
  VoiceSwitch,
} from "../components/VoicePanel.js";
import {
  getMicrophoneGain,
  isRememberableMicrophoneDevice,
  setMicrophoneOnEntry,
  withMicrophoneGain,
} from "../preferences.js";
import { currentSessionGeneration } from "../session-generation.js";
import { useRoomContinuity } from "../room-continuity.js";
import { enumerateVoiceDevices } from "../voice/policy.js";
import {
  getStudioTask,
  sameHost,
  studioDepartureLink,
} from "./admin/studio-transfer.js";
import { useSession } from "../store.js";
import { useAudioPreferences } from "../use-audio-preferences.js";
import "./sound-space.css";

const roomRoute = /^\/room\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function SoundNavigation() {
  const location = useLocation();
  const navigate = useNavigate();
  const call = useRoomContinuity();
  const inCall = call?.away;
  const { pathname } = location;
  const entry: unknown = location.state;
  const state = typeof entry === "object" && entry !== null ? entry : {};
  // A direct visit or a stale/foreign history entry always goes to our lobby.
  const from = "returnTo" in state ? state.returnTo : null;
  const previousTab = "soundTab" in state ? state.soundTab : null;
  const room = typeof from === "string" && roomRoute.test(from) ? from : null;
  const system = from === "/admin?view=system";
  const returnTo = system ? "/admin?view=system" : room;
  const tab =
    pathname.replace(/\/$/, "") === "/settings" ? "settings" : "diagnostics";
  const nextState = { returnTo, soundTab: tab };
  return (
    <header
      className="sound-navigation"
      onClickCapture={(event) => {
        const job = getStudioTask();
        if (!job) return;
        const link = studioDepartureLink(event, call?.roomPath ?? null);
        if (!link) return;
        event.preventDefault();
        if (job.stopping) return;
        const destination = link.pathname + link.search + link.hash;
        void confirmAction({
          title: "停止上传并离开？",
          message: "离开会中断未完成的上传。取消可留在当前页面继续上传。",
          confirm: "停止并离开",
          danger: true,
        }).then((accepted) => {
          const task = getStudioTask();
          if (
            accepted &&
            link.isConnected &&
            sameHost(job.owner, job.generation) &&
            (!task || task === job)
          )
            void navigate(destination);
        });
      }}
    >
      <Link
        to="/"
        className="sound-navigation__home"
        aria-label="SimpleWatch 门厅"
      >
        <Brand />
      </Link>
      <nav
        className="sound-navigation__rail glass"
        aria-label="声音和诊断"
        data-tab={tab}
        data-switch={
          (previousTab === "diagnostics" || previousTab === "settings") &&
          previousTab !== tab
            ? "true"
            : undefined
        }
      >
        <Link
          to="/settings"
          state={nextState}
          replace
          aria-current={tab === "settings" ? "page" : undefined}
        >
          <Icon name="sliders" size={18} />
          声音与设备
        </Link>
        <Link
          to="/diagnostics"
          state={nextState}
          replace
          aria-current={tab === "diagnostics" ? "page" : undefined}
        >
          <Icon name="activity" size={18} />
          连接诊断
        </Link>
      </nav>
      {inCall ? (
        <span aria-hidden="true" />
      ) : (
        <Link className="sound-navigation__back" to={returnTo ?? "/"} replace>
          <Icon name="arrow-left" size={18} />
          {system ? "返回系统" : room ? "返回放映室" : "返回门厅"}
        </Link>
      )}
    </header>
  );
}

/** The two contours preview the relative program / conversation settings.
 * These are not live microphone samples. Only the explicit mic check captures. */
function MixPreview({ program, call }: { program: number; call: number }) {
  const contour = (level: number, phase: number) =>
    Array.from({ length: 105 }, (_, i) => {
      const t = i / 104;
      const envelope = Math.sin(Math.PI * t) ** 1.4;
      const y = Math.sin(4 * Math.PI * t + phase) * envelope * 32;
      return `${i ? "L" : "M"}${i * 3},${(36 - (y * level) / 100).toFixed(2)}`;
    }).join(" ");
  return (
    <svg
      className="sound-preview"
      viewBox="0 0 312 72"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={contour(program, 0)} stroke="var(--accent)" />
      <path d={contour(call, Math.PI * 0.77)} stroke="#88bfff" />
    </svg>
  );
}

export function SettingsPage() {
  const { account, setAccount, setAdminCsrf } = useSession();
  const { preferences, setPreferences, clearAudioPreferences } =
    useAudioPreferences(account?.id);
  const call = useRoomContinuity();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [checking, setChecking] = useState(!account);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [notice, setNotice] = useState("");
  const [micNotice, setMicNotice] = useState("");
  async function prepareCheck() {
    if (!call?.away || !account) return;
    if (getStudioTask()) {
      setMicNotice("当前正在上传，请在上传结束后试音。");
      return;
    }
    const owner = account.id;
    const generation = currentSessionGeneration();
    const location = window.location.href;
    if (
      !(await confirmAction({
        title: "暂停收听并准备试音？",
        message:
          "只停止本页的节目和通话，不影响其他人。准备好后需要另点一次「麦克风试音」才开始录制。",
        confirm: "准备试音",
      }))
    )
      return;
    if (
      generation !== currentSessionGeneration() ||
      useSession.getState().account?.id !== owner ||
      window.location.href !== location
    )
      return;
    if (!call.detachForCheck.current?.())
      setMicNotice("请先关闭本机麦克风、网页共享或画中画。");
    else setMicNotice("");
  }
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (account) {
      setChecking(false);
      return;
    }
    let active = true;
    const generation = currentSessionGeneration();
    const request = openScreenRequest<AccountSession>("/api/v1/auth/session");
    void request.response
      .then((session) => {
        if (!active || !session || generation !== currentSessionGeneration())
          return;
        setAccount(session.account);
        setAdminCsrf(session.csrfToken);
      })
      .catch((error: unknown) => {
        if (!active || generation !== currentSessionGeneration()) return;
        if (!(error instanceof ApiError && error.status === 401))
          setConnectionFailed(true);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      request.cancel();
    };
  }, [account, setAccount, setAdminCsrf, connectionAttempt]);

  useEffect(() => {
    if (!account) return;
    let active = true;
    let lastRead = 0;
    const refreshDevices = () => {
      const request = ++lastRead;
      void enumerateVoiceDevices().then((items) => {
        if (active && request === lastRead && items) setDevices(items);
      });
    };
    refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener?.(
        "devicechange",
        refreshDevices,
      );
    };
  }, [account]);

  async function resetPreferences() {
    const owner = account?.id;
    if (
      !owner ||
      !(await confirmAction({
        title: "清除本机声音设置？",
        message:
          "此浏览器中所有账户的声音设置都会恢复默认，已开启的麦克风将关闭。不会删除账户或影片。",
        confirm: "清除设置",
        danger: true,
      })) ||
      useSession.getState().account?.id !== owner
    )
      return;
    clearAudioPreferences();
    setNotice("设置已清除，语音总音量恢复为 50%。");
  }

  if (!account)
    return (
      <main className="sound-space settings-shell">
        <SoundNavigation />
        <section className="sound-gate">
          {checking ? (
            <FilmLeader />
          ) : (
            <span className="sound-icon">
              <Icon name={connectionFailed ? "refresh" : "lock"} size={26} />
            </span>
          )}
          <h1>声音与设备</h1>
          <p role="status">
            {checking
              ? "正在核验登录状态…"
              : connectionFailed
                ? "暂时无法核验账户，请检查网络后重试。"
                : "请先登录，再读取本账户的声音设置。"}
          </p>
          {!checking && connectionFailed && (
            <button
              type="button"
              className="button-primary"
              onClick={() => {
                setChecking(true);
                setConnectionFailed(false);
                setConnectionAttempt((value) => value + 1);
              }}
            >
              <Icon name="refresh" size={18} />
              重新连接
            </button>
          )}
          {!checking && !connectionFailed && (
            <Link to="/" className="button-primary">
              返回门厅登录 <Icon name="arrow-right" size={18} />
            </Link>
          )}
        </section>
      </main>
    );

  const deviceKnown = isRememberableMicrophoneDevice(preferences.inputDeviceId);
  const microphoneGain = getMicrophoneGain(preferences);

  return (
    <main className="sound-space settings-shell">
      <SoundNavigation />
      <section
        key={account.id}
        className="sound-inner voice-settings"
        aria-labelledby="audio-title"
      >
        <header className="sound-heading">
          <h1 id="audio-title">声音与设备</h1>
          <div className="sound-owner">
            <VoiceAvatar name={account.username} size={32} />
            <span>
              <strong>{account.username}</strong> · 仅此浏览器
            </span>
          </div>
        </header>
        <div className="sound-desk">
          <section
            className="sound-channel sound-channel--listen settings-panel voice-settings"
            aria-labelledby="sound-listen-title"
          >
            <header className="sound-channel__head">
              <span className="sound-icon">
                <Icon name="headphones" size={23} />
              </span>
              <h2 id="sound-listen-title">收听</h2>
            </header>
            <MixPreview
              program={preferences.programVolume}
              call={preferences.callVolume}
            />
            <div className="sound-channel__faders">
              <AudioLevelControl
                id="settings-program-volume"
                label="节目音量"
                value={preferences.programVolume}
                maximum={100}
                onChange={(programVolume) =>
                  setPreferences((current) => ({ ...current, programVolume }))
                }
              />
              <AudioLevelControl
                id="settings-call-volume"
                label="语音总音量"
                value={preferences.callVolume}
                maximum={100}
                onChange={(callVolume) =>
                  setPreferences((current) => ({ ...current, callVolume }))
                }
              />
            </div>
            <VoiceOutputSelect
              id="settings-voice-output"
              value={preferences.outputDeviceId}
              devices={devices.filter((item) => item.kind === "audiooutput")}
              onChange={(outputDeviceId) =>
                setPreferences((current) => ({ ...current, outputDeviceId }))
              }
            />
            <VoiceSwitch
              label="进房和开关麦提示音"
              checked={preferences.soundCues !== false}
              onChange={(soundCues) =>
                setPreferences((current) => ({ ...current, soundCues }))
              }
            />
            <ProgramDucking
              id="settings-duck-percent"
              preferences={preferences}
              onChange={(update) =>
                setPreferences((current) => ({ ...current, ...update }))
              }
            />
          </section>

          <section
            className="sound-channel sound-channel--send settings-panel voice-settings"
            aria-labelledby="sound-mic-title"
          >
            <header className="sound-channel__head">
              <span className="sound-icon">
                <Icon name="mic" size={22} />
              </span>
              <h2 id="sound-mic-title">麦克风</h2>
            </header>
            <VoiceDeviceSelect
              id="settings-microphone-device"
              value={preferences.inputDeviceId}
              devices={devices.filter((item) => item.kind === "audioinput")}
              onChange={(inputDeviceId) =>
                call?.mixer.current
                  ? call.mixer.current((current) => ({
                      ...current,
                      inputDeviceId,
                    }))
                  : setPreferences((current) => ({ ...current, inputDeviceId }))
              }
            />
            <div className="sound-channel__gain">
              <AudioLevelControl
                key={preferences.inputDeviceId}
                id="settings-microphone-gain"
                label="麦克风发送增益"
                value={microphoneGain}
                maximum={200}
                disabled={!deviceKnown}
                hint={
                  deviceKnown ? undefined : "选择具体的输入设备后可调节增益"
                }
                onChange={(gain) =>
                  setPreferences((current) => withMicrophoneGain(current, gain))
                }
              />
              {microphoneGain === 0 && (
                <p className="sound-note" role="status">
                  增益设为 0% 不会关闭麦克风。
                </p>
              )}
            </div>
            <VoiceModeSelect
              id="settings-microphone-mode"
              value={preferences.mode}
              onChange={(mode) =>
                call?.mixer.current
                  ? call.mixer.current((current) => ({ ...current, mode }))
                  : setPreferences((current) => ({ ...current, mode }))
              }
            />
            <NoiseDial
              preferences={preferences}
              onChange={(noiseLevel) => {
                const edit = (current: typeof preferences) => ({
                  ...current,
                  noiseLevel,
                  mode: noiseLevel > 0 ? ("dialogue" as const) : current.mode,
                });
                if (call?.mixer.current) call.mixer.current(edit);
                else setPreferences(edit);
              }}
            />
            {call?.away ? (
              <section className="voice-check" aria-label="本机试音">
                <div className="voice-check__label">
                  <Icon name="waveform" size={19} />
                  <span role="status">
                    {micNotice || "试音前需要暂停本机收听"}
                  </span>
                </div>
                <div className="voice-check__tools">
                  <button type="button" onClick={() => void prepareCheck()}>
                    准备试音
                  </button>
                </div>
              </section>
            ) : (
              <LocalVoiceCheck
                accountId={account.id}
                preferences={preferences}
              />
            )}
            <VoiceSwitch
              label="按键说话"
              checked={preferences.pushToTalk}
              onChange={(pushToTalk) =>
                setPreferences((current) => ({ ...current, pushToTalk }))
              }
            />
            <VoiceSwitch
              label={
                preferences.pushToTalk ? "下次进房自动待命" : "下次进房自动开麦"
              }
              checked={preferences.microphoneOnEntry}
              onChange={(enabled) => {
                if (call?.entry.current) return call.entry.current(enabled);
                if (account && account.id === useSession.getState().account?.id)
                  setMicrophoneOnEntry(account.id, enabled);
              }}
            />
            {preferences.pushToTalk && (
              <p className="sound-note sound-note--armed">
                待命时仍在采集。切换窗口会松开发言键，保持待命。
              </p>
            )}
          </section>
        </div>

        <div className="sound-tools">
          <SystemAudioHelp />
          <button
            type="button"
            className="voice-settings__reset"
            onClick={() => void resetPreferences()}
          >
            <Icon name="refresh" size={17} />
            清除本机声音设置
          </button>
        </div>
        {notice && (
          <p className="sound-notice" role="status">
            <Icon name="check" size={17} />
            {notice}
          </p>
        )}
      </section>
    </main>
  );
}
