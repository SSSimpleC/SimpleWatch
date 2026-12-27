import type { useRoomVoice } from "../../use-room-voice.js";
import type { VoiceConnectionState } from "../../voice/types.js";
import { Icon } from "../../components/Prism.js";

type Voice = ReturnType<typeof useRoomVoice>;

const status: Record<VoiceConnectionState, string> = {
  idle: "通话未连接",
  connecting: "连接语音中",
  reconnecting: "语音重连中",
  connected: "",
  "other-tab": "语音在其他标签页",
  unsupported: "语音不可用",
  error: "语音已中断",
  closed: "通话已断开",
};

function Listening({ voice, volume }: { voice: Voice; volume: number }) {
  const muted = volume === 0;
  const locked = voice.state.output === "awaiting-gesture";
  const label = muted
    ? "恢复语音总音量"
    : locked
      ? "启用语音收听"
      : "静音所有语音";
  return (
    <button
      type="button"
      className="call-listen"
      aria-label={label}
      title={label}
      data-muted={muted || locked}
      data-locked={locked && !muted}
      onClick={() => {
        if (!locked || muted)
          voice.changePreferences((p) => ({
            ...p,
            callVolume: muted ? p.previousCallVolume || 50 : 0,
          }));
        if (muted || locked) voice.enableAudio();
      }}
    >
      <Icon
        name={muted || locked ? "headphones-off" : "headphones"}
        size={18}
      />
      <span>{muted ? "已静音" : locked ? "启用收听" : volume + "%"}</span>
    </button>
  );
}

export function BackgroundCall({
  voice,
  volume,
  zeroGain,
  onReturn,
  onStopSharing,
  warning,
  hearingSuspended,
}: {
  voice: Voice;
  volume: number;
  zeroGain: boolean;
  onReturn: () => void;
  onStopSharing: (() => void) | null;
  warning: string | undefined;
  hearingSuspended: boolean;
}) {
  const { connection, microphone, microphoneIssue } = voice.state;
  const hasMic =
    microphone === "armed" ||
    microphone === "transmitting" ||
    microphone === "requesting";
  const connected = connection === "connected";
  return (
    <aside className="room-call-bar" aria-label="后台放映室">
      <button type="button" onClick={onReturn}>
        <Icon name="arrow-left" size={18} />
        回房间
      </button>
      {!connected ? (
        <span className="call-offline" role="status">
          {status[connection]}
        </span>
      ) : (
        !hearingSuspended && <Listening voice={voice} volume={volume} />
      )}
      {hasMic ? (
        <button
          type="button"
          onClick={voice.closeMicrophone}
          className="call-live"
        >
          <Icon name="mic" size={18} />
          {microphone === "requesting"
            ? "取消开麦"
            : microphoneIssue
              ? "中断 · 关麦"
              : zeroGain
                ? "增益 0% · 关麦"
                : microphone === "armed"
                  ? "待命 · 关麦"
                  : "麦开 · 关麦"}
        </button>
      ) : (
        <span role="status">麦克风已关</span>
      )}
      {onStopSharing && (
        <button type="button" className="call-live" onClick={onStopSharing}>
          停止共享
        </button>
      )}
      {connected && hearingSuspended && (
        <div className="call-warning">
          <span role="alert">
            {warning ?? "通话输出已中断。"}{" "}
            {hasMic ? "收听暂停，麦克风仍在使用" : "收听已暂停"}
          </span>
          <button
            type="button"
            onClick={warning ? voice.retryOutputDevice : voice.enableAudio}
          >
            重试收听
          </button>
        </div>
      )}
    </aside>
  );
}
