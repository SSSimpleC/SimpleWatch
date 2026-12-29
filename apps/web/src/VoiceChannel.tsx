import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChannelDock,
  type ChannelDockProps,
} from "./components/ChannelDock.js";
import type { VoicePanelProps } from "./components/VoicePanel.js";
import { useOnlineMembers } from "./use-online-members.js";
import { useAudioPreferences } from "./use-audio-preferences.js";
import { useAccountVoice } from "./use-room-voice.js";
import { withParticipantVolume, withSharedVolume } from "./preferences.js";
import { enumerateVoiceDevices } from "./voice/policy.js";
import { useSession } from "./store.js";

type ChannelValue = {
  voice: ReturnType<typeof useAccountVoice>;
  dock: ChannelDockProps;
  embedded: boolean;
  embed: (active: boolean) => void;
};
const Context = createContext<ChannelValue | null>(null);

// The player consumes only program-impacting state, never the 10 Hz voice
// meters or detailed diagnostics. The roster subscribes to the full mixer.
type PlayerAudio = {
  embedded: boolean;
  embed: ChannelValue["embed"];
  joined: boolean;
  talking: boolean;
  sharing: boolean;
  connection: ChannelValue["voice"]["state"]["connection"];
  output: ChannelValue["voice"]["state"]["output"];
  sink: ChannelValue["voice"]["state"]["sink"];
  enableAudio(): void;
};
const PlayerContext = createContext<PlayerAudio | null>(null);

export function useVoiceChannel() {
  const channel = useContext(Context);
  if (!channel) throw new Error("语音频道尚未初始化");
  return channel;
}

// The RTC owner outlives every route, including the screening room. A
// mounted player provides its own presentation of the *same* controls;
// navigation, lazy loading and admission errors fall back to the dock.
export function VoiceChannelProvider({ children }: { children: ReactNode }) {
  const account = useSession((s) => s.account);
  const accountId = account?.id ?? null;
  const { preferences, setPreferences } = useAudioPreferences(accountId);
  const online = useOnlineMembers(accountId);
  const voice = useAccountVoice(accountId, preferences, online);
  const [embedded, embed] = useState(false);
  const voiceState = voice.state.connection;
  const [inputDevices, setInputDevices] = useState<
    Array<{ deviceId: string; label: string }>
  >([]);
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    if (!accountId || !voice.joined) {
      setInputDevices([]);
      setOutputDevices([]);
      return;
    }
    let active = true;
    let lastRead = 0;
    const refresh = () => {
      const request = ++lastRead;
      void enumerateVoiceDevices().then((devices) => {
        if (active && request === lastRead && devices) {
          setOutputDevices(
            devices.filter((device) => device.kind === "audiooutput"),
          );
          setInputDevices(
            devices
              .filter((device) => device.kind === "audioinput")
              .map(({ deviceId, label }) => ({ deviceId, label })),
          );
        }
      });
    };
    refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
    };
  }, [accountId, voice.joined, voice.state.microphone]);

  const panel: VoicePanelProps = {
    preferences,
    onPreferencesChange: voice.changePreferences,
    onEntryChange: voice.changeEntry,
    selfName: account?.username ?? "自己",
    connection: voiceState === "closed" ? "idle" : voiceState,
    output: voice.state.output,
    ...(voice.state.mediaListening !== undefined && {
      mediaListening: voice.state.mediaListening,
      onMediaListening: voice.setMediaListening,
    }),
    noiseState: voice.state.noiseState ?? "off",
    inputProcessing: voice.state.inputProcessing ?? null,
    share: {
      stage: voice.state.audioShare ?? "idle",
      setGain: voice.changeShareGain,
      activeGain: voice.state.activeShareGain ?? null,
      interrupted: voice.state.audioShareInterrupted ?? false,
      source: voice.state.audioShareSource ?? null,
      error: voice.state.audioShareError ?? null,
      start: voice.startAudioShare,
      cancelPending: voice.cancelPendingShare,
      stop: voice.stopAudioShare,
      refresh: voice.refreshSharedAudio,
      senders: voice.state.participants.filter(
        (p) => p.connected && p.sharingAudio && p.accountId,
      ),
      adjust(id, volume) {
        if (
          !accountId ||
          useSession.getState().account?.id !== accountId ||
          id === accountId ||
          !voice.state.participants.some(
            (p) => p.sharingAudio && p.accountId === id,
          )
        )
          return;
        setPreferences((current) => withSharedVolume(current, id, volume));
      },
    },
    onApplyNoise: voice.applyNoiseNow,
    microphone: voice.state.microphone,
    microphoneIssue: voice.state.microphoneIssue ?? null,
    inputDevices,
    outputDevices,
    sink: voice.state.sink ?? "default",
    onRetryOutput: voice.retryOutputDevice,
    restoreBlocked: voice.restoreBlocked,
    effectiveInputDeviceId: voice.state.activeInputDeviceId,
    microphoneLevel: voice.state.inputLevel,
    microphoneOverloaded: voice.state.inputOverloaded,
    outputOverloaded: voice.state.outputOverloaded,
    channels: voice.state.captureChannelsConfirmed
      ? voice.state.captureChannels
      : null,
    error: voice.state.error,
    microphoneError: voice.state.microphoneError,
    diagnostics: voice.diagnostics
      ? [
          {
            label: "麦克风上限",
            value: `${voice.diagnostics.targetBitrateKbps} kbps · 单声道`,
          },
          ...(voice.state.audioShare === "live"
            ? [
                { label: "共享上限", value: "128 kbps · 立体声" },
                {
                  label: "共享采集",
                  value: voice.diagnostics.shareCaptureHz
                    ? voice.diagnostics.shareCaptureHz / 1000 + " kHz"
                    : "—",
                },
                {
                  label: "共享发送",
                  value:
                    (voice.diagnostics.shareSendKbps?.toFixed(1) ?? "—") +
                    " kbps",
                },
              ]
            : []),
          ...(voice.state.participants.some((p) => p.sharingAudio)
            ? [
                {
                  label: "共享接收",
                  value:
                    (voice.diagnostics.shareReceiveKbps?.toFixed(1) ?? "—") +
                    " kbps",
                },
                {
                  label: "共享丢包",
                  value:
                    (voice.diagnostics.shareLossPercent?.toFixed(2) ?? "—") +
                    "%",
                },
                {
                  label: "共享补样",
                  value:
                    (voice.diagnostics.shareConcealmentPercent?.toFixed(2) ??
                      "—") + "%",
                },
                {
                  label: "缓冲增删样本",
                  value:
                    (voice.diagnostics.shareStretchPercent?.toFixed(2) ?? "—") +
                    "%",
                },
              ]
            : []),
          {
            label: "麦克风发送",
            value: `${voice.diagnostics.sendBitrateKbps?.toFixed(1) ?? "—"} kbps`,
          },
          {
            label: "人声接收",
            value: `${voice.diagnostics.receiveBitrateKbps?.toFixed(1) ?? "—"} kbps`,
          },
          {
            label: "往返",
            value: `${voice.diagnostics.roundTripTimeMs?.toFixed(0) ?? "—"} ms`,
          },
          {
            label: "人声丢包",
            value: `${voice.diagnostics.packetLossPercent?.toFixed(1) ?? "—"}%`,
          },
          {
            label: "抖动",
            value: `${voice.diagnostics.jitterMs?.toFixed(1) ?? "—"} ms`,
          },
          {
            label: "接收缓冲",
            value: `${voice.diagnostics.jitterBufferMs?.toFixed(1) ?? "—"} ms`,
          },
          {
            label: "混音采样率",
            value: voice.diagnostics.contextRateHz
              ? voice.diagnostics.contextRateHz / 1000 + " kHz"
              : "—",
          },
          {
            label: "音频引擎",
            value: voice.diagnostics.contextState,
          },
        ]
      : [],
    onEnableAudio: voice.enableAudio,
    onToggleMicrophone: voice.toggleMicrophone,
    onTemporaryGain: voice.changeTemporaryGain,
    temporaryGain: voice.state.temporaryMicGain ?? 100,
    onRetry: voice.retry,
    onTakeover: voice.takeOverTab,
    onPushToTalk: voice.pressToTalk,
  };
  const dock: ChannelDockProps = {
    online,
    accountId,
    panel,
    state: voice.state,
    joined: voice.joined,
    onJoin: voice.retry,
    onLeave: voice.disconnect,
    ...(account?.role === "host" && { onRemoveVoice: voice.removeParticipant }),
    onParticipantVolumeChange(id, value) {
      if (
        !accountId ||
        useSession.getState().account?.id !== accountId ||
        id === accountId ||
        (!voice.state.participants.some(
          (p) => p.connected && p.accountId === id,
        ) &&
          !online.some((p) => p.accountId === id))
      )
        return;
      setPreferences((current) => withParticipantVolume(current, id, value));
    },
  };

  const enable = useRef(voice.enableAudio);
  useLayoutEffect(() => {
    enable.current = voice.enableAudio;
  });
  const { connection, output, sink } = voice.state;
  const { joined } = voice;
  const talking = preferences.autoDuck && voice.anyoneSpeaking;
  const sharing = !!panel.share && panel.share.stage !== "idle";
  const player = useMemo<PlayerAudio>(
    () => ({
      embed,
      embedded,
      joined,
      talking,
      sharing,
      connection,
      output,
      sink,
      enableAudio: () => enable.current(),
    }),
    [embedded, joined, talking, sharing, connection, output, sink],
  );

  return (
    <Context.Provider value={{ voice, dock, embed, embedded }}>
      <PlayerContext.Provider value={player}>{children}</PlayerContext.Provider>
      {account && !embedded && <ChannelDock key={account.id} {...dock} />}
    </Context.Provider>
  );
}

export function usePlayerChannel(visible: boolean) {
  const channel = useContext(PlayerContext);
  if (!channel) throw new Error("语音频道尚未初始化");
  const { embed } = channel;
  useLayoutEffect(() => {
    if (!visible) return;
    // A lobby user may be changing a microphone/volume when the Host
    // opens a screening. Finish their dialog before relocating the controls.
    const surface = document.querySelector(".channel-dock");
    let frame = 0;
    const place = (event?: Event) => {
      if (surface?.querySelector("dialog[open]")) return;
      embed(true);
      if (!event) return;
      const target = event.target;
      const selector =
        target instanceof HTMLElement && target.matches(".voice-options")
          ? ".dock-more[aria-label='语音设置']"
          : ".dock-more";
      frame = requestAnimationFrame(() => {
        if (document.activeElement === document.body)
          document
            .querySelector<HTMLElement>(".room-shell .voice-panel " + selector)
            ?.focus({ preventScroll: true });
      });
    };
    place();
    surface?.addEventListener("close", place, true);
    return () => {
      cancelAnimationFrame(frame);
      surface?.removeEventListener("close", place, true);
      embed(false);
    };
  }, [visible, embed, channel.joined]);
  return channel;
}
