import { useLayoutEffect, useRef, useState } from "react";
import type { AudioPreferences } from "../preferences.js";
import { subscribeAudioPreferenceResets } from "../preferences.js";
import { SESSION_RELEASE_EVENT } from "../session-lifecycle.js";
import { useSession } from "../store.js";
import { LocalMicCheck, type MicCheckState } from "../voice/local-check.js";
import { confirmAction } from "./ConfirmAction.js";
import { InputReport } from "./InputProcessing.js";
import { Icon } from "./Prism.js";
import { AudioMeter } from "./VoicePanel.js";

interface CheckProps {
  accountId: string;
  preferences: AudioPreferences;
}

export function LocalVoiceCheck({
  accountId,
  preferences,
  joined,
  onLeave,
}: CheckProps & { joined: boolean; onLeave(this: void): void }) {
  async function prepare(trigger: HTMLButtonElement) {
    const accepted = await confirmAction({
      title: "退出语音频道？",
      message:
        "退出会停止你在频道里的声音共享，不影响节目和上传。点「麦克风试音」才会录制。再加入频道时会停止试音并清除录音。",
      confirm: "退出频道",
    });
    if (
      accepted &&
      trigger.isConnected &&
      useSession.getState().account?.id === accountId
    )
      onLeave();
  }
  // Joining unmounts the recorder and releases capture in a layout cleanup
  // before the channel starts its next voice session.
  if (!joined)
    return <Recorder accountId={accountId} preferences={preferences} />;
  return (
    <section className="voice-check" aria-label="本机试音">
      <div className="voice-check__label">
        <Icon name="waveform" size={19} />
        <span>试音仅限本机</span>
      </div>
      <div className="voice-check__tools">
        <button
          type="button"
          onClick={(event) => void prepare(event.currentTarget)}
        >
          退出频道再试音
        </button>
      </div>
    </section>
  );
}

function Recorder({ accountId, preferences }: CheckProps) {
  const check = useRef<LocalMicCheck | null>(null);
  const [preview, setPreview] = useState<MicCheckState>({ step: "idle" });
  useLayoutEffect(() => {
    const cancel = () => {
      check.current?.stop();
      check.current = null;
      setPreview({ step: "idle" });
    };
    const hidden = () => {
      if (document.visibilityState !== "visible") cancel();
    };
    const blur = () => check.current?.blur();
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    const offReset = subscribeAudioPreferenceResets(cancel);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("blur", blur);
    window.addEventListener("pagehide", cancel);
    window.addEventListener("keydown", escape);
    window.addEventListener(SESSION_RELEASE_EVENT, cancel);
    return () => {
      offReset();
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("blur", blur);
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("keydown", escape);
      window.removeEventListener(SESSION_RELEASE_EVENT, cancel);
      const active = check.current;
      check.current = null;
      active?.stop();
      setPreview({ step: "idle" });
    };
  }, [accountId, preferences]);

  function record() {
    if (
      useSession.getState().account?.id !== accountId ||
      document.visibilityState !== "visible"
    )
      return;
    check.current?.stop();
    const next = new LocalMicCheck(accountId, preferences, (state) => {
      if (check.current !== next) return;
      if (state.step === "idle" || state.step === "error") check.current = null;
      setPreview(state);
    });
    check.current = next;
    void next.start();
  }
  const canRecord = preview.step === "idle" || preview.step === "error";
  const notice =
    preview.step === "error"
      ? preview.message
      : preview.step === "recording"
        ? "正在录制 · " + preview.seconds + " 秒"
        : preview.step === "permission"
          ? "正在请求麦克风"
          : preview.step === "warming"
            ? "正在准备麦克风"
            : preview.step === "playing"
              ? "正在本机试听"
              : preview.step === "saved"
                ? preview.quiet
                  ? "录音很轻，请检查输入"
                  : "已停麦 · 仅本机可听"
                : "录 4 秒，不上传";

  return (
    <section
      className="voice-check"
      aria-label="本机试音"
      data-step={preview.step}
    >
      <div className="voice-check__label">
        {preview.step === "recording" ? (
          <AudioMeter label="试音输入电平" level={preview.level} />
        ) : (
          <Icon name="waveform" size={19} />
        )}
        <span role="status">{notice}</span>
      </div>
      <div className="voice-check__tools">
        {canRecord ? (
          <button type="button" onClick={record}>
            <Icon name="mic" size={16} />
            麦克风试音
          </button>
        ) : (
          <>
            {preview.step === "saved" && (
              <button type="button" onClick={() => check.current?.play()}>
                <Icon name="play" size={15} />
                试听
              </button>
            )}
            <button type="button" onClick={() => check.current?.stop()}>
              {preview.step === "playing"
                ? "停止并清除"
                : preview.step === "saved"
                  ? "清除"
                  : "取消试音"}
            </button>
          </>
        )}
      </div>
      {(preview.step === "playing" || preview.step === "saved") && (
        <InputReport processing={preview.inputProcessing} sample />
      )}
      {(preview.step === "playing" || preview.step === "saved") &&
        preview.fallback && (
          <small role="status">本段试音未使用网页增强降噪。</small>
        )}
      {(preview.step === "playing" || preview.step === "saved") &&
        preview.anonymous && (
          <small role="status">未识别输入设备 · 本次增益 100%</small>
        )}
    </section>
  );
}
