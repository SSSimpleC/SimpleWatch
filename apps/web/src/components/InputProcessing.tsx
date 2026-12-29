import type { InputProcessing } from "../voice/types.js";
import { Icon } from "./Prism.js";
import "./input-processing.css";

interface ProcessingProps {
  processing: InputProcessing | null | undefined;
}

function status(value: InputProcessing["echoCancellation"]) {
  switch (value) {
    case "all":
      return "全部播放声";
    case "remote-only":
      return "仅远端";
    case true:
      return "已开启";
    case false:
      return "已关闭";
    default:
      return "未报告";
  }
}

/** The browser reports capture settings, not the active OS preset. */
export function InputReport({
  processing,
  sample = false,
}: ProcessingProps & { sample?: boolean }) {
  if (!processing) return null;
  const fields = [
    ["回声消除", processing.echoCancellation],
    ["人声隔离", processing.voiceIsolation],
    ["背景降噪", processing.noiseSuppression],
    ["自动增益", processing.autoGainControl],
  ] as const;
  return (
    <div className="input-report">
      <strong>{sample ? "本段试音" : "当前采集"} · 浏览器报告</strong>
      {fields.every(([, value]) => value === null) ? (
        <span>浏览器未报告麦克风处理状态。</span>
      ) : (
        <dl>
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd
                data-state={value === null ? "unknown" : value ? "on" : "off"}
              >
                {status(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

export function SystemInput({ processing }: ProcessingProps) {
  return (
    <div className="system-input">
      <p>优先请求浏览器和设备处理人声，不叠加网页降噪。</p>
      <InputReport processing={processing} />
      <p className="system-input__echo">
        {processing?.echoCancellation === false &&
          "回声消除已关闭，建议戴耳机。"}
        麦克风的回声消除不会过滤单独共享的声音。
      </p>
      <details>
        <summary>
          如何开启设备降噪？
          <Icon name="chevron-down" size={17} />
        </summary>
        <div className="system-input__guide">
          <p>网页无法切换或确认下列系统效果。可用选项因设备和浏览器而异。</p>
          <p>
            <strong>iPhone / iPad</strong> 开麦后打开控制中心，点浏览器控制项 →
            麦克风模式。想突出人声选“语音突显”，保留环境声选“宽谱”；也可按需选“自动”或“标准”。
          </p>
          <p>
            <strong>Mac</strong>{" "}
            开麦后，在菜单栏的“视频”中打开“麦克风模式”，选“语音突显”。
          </p>
          <p>
            <strong>Windows 11</strong>{" "}
            在快速设置中打开“工作室效果”，找“语音聚焦”。建议使用内置麦克风。
          </p>
          <p>
            <strong>Android</strong>{" "}
            免提通话时下拉快捷面板。部分三星机型可在“麦克风模式”中选 Voice
            Focus。
          </p>
        </div>
      </details>
    </div>
  );
}
