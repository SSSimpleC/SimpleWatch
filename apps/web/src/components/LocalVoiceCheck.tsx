import { useLayoutEffect, useRef, useState } from "react";
import type { AudioPreferences } from "../preferences.js";
import { subscribeAudioPreferenceResets } from "../preferences.js";
import { SESSION_RELEASE_EVENT } from "../session-lifecycle.js";
import { useSession } from "../store.js";
import { LocalMicCheck, type MicCheckState } from "../voice/local-check.js";
import { Icon } from "./Prism.js";
import { AudioMeter } from "./VoicePanel.js";

export function LocalVoiceCheck({
  accountId,
  preferences,
}: {
  accountId: string;
  preferences: AudioPreferences;
}) {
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
      {(preview.step === "playing" || preview.step === "saved") &&
        preview.fallback && <small role="status">此段使用了系统降噪</small>}
      {(preview.step === "playing" || preview.step === "saved") &&
        preview.anonymous && (
          <small role="status">未识别输入设备 · 本次增益 100%</small>
        )}
    </section>
  );
}
