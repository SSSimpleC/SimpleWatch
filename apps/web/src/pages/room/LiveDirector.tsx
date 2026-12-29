import { useEffect, useState } from "react";
import type { PlaybackStatusSummary } from "@simplewatch/contracts";
import {
  advanceTrends,
  listenerCondition,
  pipelineAdvice,
  type ListenerTrends,
} from "../../live-report.js";
import { estimateSpread } from "../../live-frame-clock.js";
import {
  codecPreview,
  receiverAdvice,
  receiverLabel,
} from "../../live-receiver.js";
import type { LiveStatus } from "../../api.js";
import { ObsSetup } from "./ObsSetup.js";
import { IsolationGuide } from "./LiveSources.js";
import { Icon } from "../../components/Prism.js";
import { revealReport } from "./reveal-report.js";

interface DirectorProps {
  readonly status: LiveStatus | undefined;
  readonly state: LiveStatus["state"] | undefined;
  readonly onSetup: () => void;
}

const liveMessages = {
  online: "正在直播",
  offline: "等待直播信号",
  unknown: "无法确认直播信号",
  checking: "正在检查直播信号",
} as const;

export function sourceIssue(status: LiveStatus | undefined) {
  if (!status || status.state === "unknown") return "";
  if (
    status.videoCodec &&
    status.videoCodec !== "H264" &&
    !(status.videoCodec === "H265" && status.sourceType !== "tab")
  )
    return `当前为 ${status.videoCodec}，请改用 H.264 硬件编码`;
  if (status.audioChannelCount && status.audioChannelCount !== 2)
    return status.audioChannelCount === 1
      ? "检测到单声道，请将 OBS 音频设为立体声并重新推流"
      : "请将 OBS 环绕声切换为立体声";
  if (status.audioTrackCount > 1 || status.videoTrackCount > 1)
    return "请只推送一路视频和一条立体声音轨";
  if (status.audioCodec && status.audioCodec !== "Opus")
    return "请使用 Opus 立体声编码";
  if (status.hasVideo && !status.hasAudio) return "缺少音轨，请检查 OBS 输出";
  if (status.hasAudio && !status.hasVideo) return "缺少画面，请检查 OBS 视频源";
  return "";
}

// Opening the picker does not change the broadcast. A capture dialog,
// pending WHIP session or an OBS path with missing tracks is not on air.
export function livePickerLabel(
  status: LiveStatus | undefined,
  state: DirectorProps["state"],
) {
  if (status?.draining) return "正在断开上一场推流";
  if (state === "unknown" || status?.state === "unknown")
    return liveMessages.unknown;
  const issue = sourceIssue(status);
  if (issue) return issue;
  if (state === "online" && status?.state === "online") {
    if (status.obsRejected) return "网页共享中 · OBS 未接管";
    if (status.sourceHealth === "poor") return "直播中 · 上行波动";
    return "直播仍在继续";
  }
  return state === "offline" ? liveMessages.offline : liveMessages.checking;
}

export function LiveDirector({ status, state, onSetup }: DirectorProps) {
  const issue = sourceIssue(status);
  const live = state === "online" && status?.state === "online" && !issue;
  const title = status?.draining
    ? "正在断开上一场推流"
    : issue
      ? "推流设置需要调整"
      : liveMessages[state ?? "checking"];
  return (
    <div className="live-director-view" data-on-air={live}>
      <div className="director-beacon" aria-hidden="true">
        <i />
        <i />
        <i />
        <Icon name="radio" size={34} />
      </div>
      <h2 aria-live="polite">{title}</h2>
      {issue ? (
        <p role="alert" className="director-warning">
          {issue}
        </p>
      ) : state === "unknown" ? (
        <p>正在重试</p>
      ) : null}
      {!live && status?.sourceType !== "tab" && (
        <button
          type="button"
          className="obs-guide-launch"
          aria-haspopup="dialog"
          onClick={onSetup}
        >
          <Icon name="settings" size={17} />
          设置 OBS
        </button>
      )}
      {live && (
        <dl className="director-readings">
          <div>
            <dt>视频</dt>
            <dd>
              {status.videoCodec === "H264"
                ? "H.264"
                : status.videoCodec === "H265"
                  ? "H.265"
                  : (status.videoCodec ?? "—")}
            </dd>
          </div>
          <div>
            <dt>{status.audioCodec ?? "音频"}</dt>
            <dd>{status.audioChannelCount === 2 ? "双声道" : "待确认"}</dd>
          </div>
          <div>
            <dt>上行速率</dt>
            <dd>
              {status?.sourceBitrateMbps?.toFixed(2) ?? "—"} <span>Mbps</span>
            </dd>
          </div>
          <div>
            <dt>上行丢包</dt>
            <dd>
              {status?.sourcePacketLossPercent?.toFixed(2) ?? "—"}
              <span>%</span>
            </dd>
          </div>
        </dl>
      )}
      {status?.obsRejected && (
        <p className="director-warning" role="status">
          OBS 音视频轨道不符合要求，未接管网页共享
        </p>
      )}
      {live && status.sourceHealth === "poor" && (
        <p className="director-warning" role="status">
          推流端上行波动，请检查网络与推流速率
        </p>
      )}
    </div>
  );
}

interface ConfigurationProps {
  readonly guide: boolean;
  readonly showGuide: (open: boolean) => void;
  readonly config: { url: string; token: string } | null;
  readonly error: string;
  readonly onRetry: () => void;
  readonly onRotate: () => void;
}

export function PublishControls({
  guide,
  showGuide,
  config,
  error,
  onRetry,
  onRotate,
}: ConfigurationProps) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState<
    "address" | "token" | "both" | "failed" | null
  >(null);
  useEffect(() => {
    setRevealed(false);
    setCopied(null);
  }, [config, guide]);
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(false), 20000);
    const conceal = () => {
      if (document.hidden) setRevealed(false);
    };
    document.addEventListener("visibilitychange", conceal);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", conceal);
    };
  }, [revealed]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 3500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy(part: "address" | "token" | "both") {
    if (!config) return;
    try {
      const text =
        part === "both"
          ? [config.url, config.token].join("\n")
          : part === "token"
            ? config.token
            : config.url;
      await navigator.clipboard.writeText(text);
      setCopied(part);
    } catch {
      setCopied("failed");
    }
  }

  return (
    <section className="publish-config" aria-label="OBS 推流配置">
      <header className="room-section-heading">
        <h2>
          <Icon name="radio" size={21} />
          OBS 推流
        </h2>
        <button
          className="obs-guide-launch"
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            setRevealed(false);
            showGuide(true);
          }}
        >
          <Icon name="settings" size={18} />
          OBS 推流助手
        </button>
      </header>
      {guide && (
        <ObsSetup
          available={!!config}
          copied={copied}
          copy={(part) => void copy(part)}
          onDismiss={() => showGuide(false)}
        />
      )}
      {error && (
        <p role="alert" className="room-error-line">
          {error}
        </p>
      )}
      {!config ? (
        <div className="room-config-loading" role="status">
          {error ? (
            <button type="button" onClick={onRetry}>
              重新获取配置
            </button>
          ) : (
            "正在读取推流配置…"
          )}
        </div>
      ) : (
        <>
          <div className="publish-field">
            <span>服务器</span>
            <div className="publish-value">
              <code dir="ltr">{config.url}</code>
              <button
                type="button"
                className="room-tool"
                aria-label="复制推流地址"
                title="复制推流地址"
                onClick={() => void copy("address")}
              >
                <Icon
                  name={copied === "address" ? "check" : "copy"}
                  size={19}
                />
              </button>
            </div>
          </div>
          <div className="publish-field">
            <span>Bearer 令牌</span>
            <div className="publish-value">
              <code dir="ltr" data-masked={!revealed}>
                {revealed ? config.token : "•••• •••• •••• ••••"}
              </code>
              <button
                type="button"
                className="room-tool"
                aria-label={revealed ? "隐藏推流密钥" : "显示推流密钥"}
                title={revealed ? "隐藏推流密钥" : "显示推流密钥"}
                onClick={() => setRevealed((previous) => !previous)}
              >
                <Icon name={revealed ? "eye-off" : "eye"} size={19} />
              </button>
              <button
                type="button"
                className="room-tool"
                aria-label="复制推流密钥"
                title="复制推流密钥"
                onClick={() => void copy("token")}
              >
                <Icon name={copied === "token" ? "check" : "copy"} size={19} />
              </button>
            </div>
          </div>
          {copied && (
            <p className="room-copy-status" role="status">
              {copied === "failed"
                ? "无法访问剪贴板，请选中文字手动复制。"
                : copied === "address"
                  ? "推流地址已复制"
                  : copied === "token"
                    ? "推流密钥已复制"
                    : "地址和密钥已复制"}
            </p>
          )}
          <div className="publish-actions">
            <button
              type="button"
              className="room-light-action"
              onClick={() => void copy("both")}
            >
              <Icon name={copied === "both" ? "check" : "copy"} size={17} />
              {copied === "both" ? "已复制" : "复制地址和密钥"}
            </button>
            <button
              type="button"
              className="room-light-action room-danger-link"
              onClick={onRotate}
            >
              重置推流凭据
            </button>
          </div>
        </>
      )}
      <IsolationGuide />
    </section>
  );
}

type Listener = PlaybackStatusSummary["reports"][number];

export function AudienceMonitor({
  listeners,
  hevc = false,
  preview = false,
  onlineViewers,
}: {
  listeners: Listener[];
  hevc?: boolean;
  preview?: boolean;
  onlineViewers: string[];
}) {
  const [previous, setPrevious] = useState<ListenerTrends>(() => new Map());
  const trends = advanceTrends(previous, listeners);
  useEffect(() => {
    if (previous !== trends) setPrevious(trends);
  }, [previous, trends]);
  if (preview && onlineViewers.length)
    return (
      <div className="live-codec-preview">
        <Icon name="activity" size={18} />
        <span>{codecPreview(listeners, onlineViewers)}</span>
      </div>
    );
  if (preview || !listeners.length) return null;
  const playing = listeners.filter(({ report }) => report.state === "playing");
  const spread = estimateSpread(playing);
  const advice = pipelineAdvice(listeners, trends);
  const codecAdvice = receiverAdvice(
    listeners.filter((l) => onlineViewers.includes(l.memberId)),
    hevc,
  );
  return (
    <section className="audience-monitor" aria-label="直播接收情况">
      <h2>
        <Icon name="activity" size={20} /> 观众接收
        {spread !== null && (
          <span data-warning={spread >= 1000}>
            同帧时差
            {spread < 10 ? " < 10" : "约 " + Math.round(spread / 10) * 10} ms
          </span>
        )}
      </h2>
      {codecAdvice && <p role="status">{codecAdvice}</p>}
      {listeners.map((listener) => {
        const {
          memberId,
          nickname,
          report,
          liveStats: stats,
          livePipeline,
          liveMotion,
        } = listener;
        const condition =
          hevc && listener.liveReceiver === "hevc-failed"
            ? "未能播放"
            : listenerCondition(listener, trends);
        const warn = ![
          "播放中",
          "连接中",
          "待测量",
          "等待播放",
          "接收低帧",
        ].includes(condition);
        return (
          <details
            key={memberId}
            className="room-disclosure"
            data-warning={warn}
            onToggle={(event) => revealReport(event.currentTarget)}
          >
            <summary>
              <strong>{nickname}</strong>
              <span>{report.fps?.toFixed(0) ?? "—"} fps</span>
              <span>{condition}</span>
              <Icon name="chevron-down" size={16} />
            </summary>
            <dl>
              <div>
                <dt>H.265 直播</dt>
                <dd>{receiverLabel(listener.liveReceiver, hevc)}</dd>
              </div>
              <div>
                <dt>接收</dt>
                <dd>{livePipeline?.receivedFps?.toFixed() ?? "—"} fps</dd>
              </div>
              <div>
                <dt>解码</dt>
                <dd>{stats?.decodedFps?.toFixed() ?? "—"} fps</dd>
              </div>
              <div>
                <dt>呈现</dt>
                <dd>{report.fps?.toFixed() ?? "—"} fps</dd>
              </div>
              <div>
                <dt>视频</dt>
                <dd>{stats?.bitrateMbps?.toFixed(2) ?? "—"} Mbps</dd>
              </div>
              <div>
                <dt>节目声</dt>
                <dd>{stats?.audioKbps?.toFixed() ?? "—"} kbps</dd>
              </div>
              <div>
                <dt>丢包</dt>
                <dd>{stats?.packetLossPercent?.toFixed(2) ?? "—"}%</dd>
              </div>
              <div>
                <dt>接收缓冲</dt>
                <dd>{stats?.jitterBufferMs?.toFixed() ?? "—"} ms</dd>
              </div>
              <div>
                <dt>最低缓冲</dt>
                <dd>{livePipeline?.minimumBufferMs?.toFixed() ?? "—"} ms</dd>
              </div>
              <div>
                <dt>新增停顿</dt>
                <dd>{stats?.freezes ?? "—"}</dd>
              </div>
              {liveMotion && (
                <>
                  <div>
                    <dt>帧间隔 · 中位 / P99</dt>
                    <dd>
                      {liveMotion.medianMs} / {liveMotion.p99Ms} ms
                    </dd>
                  </div>
                  <div>
                    <dt>近 {liveMotion.seconds} 秒 · 双帧 / 长帧</dt>
                    <dd>
                      {liveMotion.doubles} / {liveMotion.longGaps}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </details>
        );
      })}
      {advice && <p role="status">{advice}</p>}
    </section>
  );
}
