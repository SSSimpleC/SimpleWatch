import { useEffect, useState } from "react";
import type { PlaybackStatusSummary } from "@simplewatch/contracts";
import { listenerCondition } from "../../live-report.js";
import { estimateSpread } from "../../live-frame-clock.js";
import type { LiveStatus } from "../../api.js";
import { Icon } from "../../components/Prism.js";

interface DirectorProps {
  readonly status: LiveStatus | undefined;
  readonly state: LiveStatus["state"] | undefined;
}

const liveMessages = {
  online: "正在直播",
  offline: "等待 OBS 推流",
  unknown: "无法确认直播信号",
  checking: "正在检查直播信号",
} as const;

export function sourceIssue(status: LiveStatus | undefined) {
  if (!status || status.state === "unknown") return "";
  if (status.videoCodec && status.videoCodec !== "H264")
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

export function LiveDirector({ status, state }: DirectorProps) {
  const issue = sourceIssue(status);
  const live = state === "online" && status?.state === "online" && !issue;
  const title = issue ? "推流设置需要调整" : liveMessages[state ?? "checking"];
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
      {live && (
        <dl className="director-readings">
          <div>
            <dt>视频</dt>
            <dd>
              {status.videoCodec === "H264"
                ? "H.264"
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
      {live && status.sourceHealth === "poor" && (
        <p className="director-warning" role="status">
          上行波动，请检查 OBS 统计
        </p>
      )}
    </div>
  );
}

interface ConfigurationProps {
  readonly config: { url: string; token: string } | null;
  readonly error: string;
  readonly onRetry: () => void;
  readonly onRotate: () => void;
}

export function PublishControls({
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
  }, [config]);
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
        {config && (
          <button
            type="button"
            className="room-light-action"
            onClick={() => void copy("both")}
          >
            <Icon name={copied === "both" ? "check" : "copy"} size={17} />
            {copied === "both" ? "已复制" : "复制完整配置"}
          </button>
        )}
      </header>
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
            <span>WHIP 地址</span>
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
            <span>推流密钥</span>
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
            <ObsGuide />
            <button
              type="button"
              className="room-light-action room-danger-link"
              onClick={onRotate}
            >
              重新生成 OBS 配置
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const obsProfiles = [
  { name: "清晰", size: "1920 × 1080", rate: 5500 },
  { name: "高运动", size: "1600 × 900", rate: 4800 },
  { name: "弱网", size: "1280 × 720", rate: 3200 },
] as const;
const hardware = [
  ["Apple VT", "Apple VT H.264 硬件编码，取消「使用 B 帧」"],
  ["NVIDIA", "NVENC H.264 · P5 · 低延迟 · 关闭前瞻"],
  ["Intel", "Quick Sync H.264 · TU4 · 超低延迟"],
  ["AMD", "AMF H.264 · 优先质量，过载时用均衡"],
] as const;

function ObsGuide() {
  const [profile, select] = useState<(typeof obsProfiles)[number]>(
    obsProfiles[0],
  );
  const [encoder, choose] = useState<(typeof hardware)[number]>(hardware[0]);
  return (
    <details className="room-disclosure obs-help">
      <summary>
        OBS 设置建议 <Icon name="chevron-down" size={17} />
      </summary>
      <div className="obs-choices">
        <div role="group" aria-label="推荐场景">
          {obsProfiles.map((item) => (
            <button
              key={item.name}
              type="button"
              aria-pressed={profile === item}
              onClick={() => select(item)}
            >
              {item.name}
            </button>
          ))}
        </div>
        <div className="obs-encoder">
          <select
            aria-label="硬件编码器"
            value={encoder[0]}
            onChange={(e) =>
              choose(
                hardware.find((item) => item[0] === e.target.value) ??
                  hardware[0],
              )
            }
          >
            {hardware.map(([name]) => (
              <option key={name}>{name}</option>
            ))}
          </select>
          <Icon name="chevron-down" size={16} />
        </div>
      </div>
      <dl aria-live="polite">
        <div>
          <dt>视频</dt>
          <dd>
            {profile.size} · 30 fps · <span>CBR {profile.rate} kbps</span>
          </dd>
        </div>
        <div>
          <dt>硬件</dt>
          <dd>{encoder[1]}</dd>
        </div>
        <div>
          <dt>关键帧</dt>
          <dd>1 秒 · B 帧 0 · 关闭串流延迟</dd>
        </div>
        <div>
          <dt>节目声</dt>
          <dd>Opus 48 kHz · 立体声 · 192 kbps</dd>
        </div>
      </dl>
      <p>
        音轨只选一条，关闭单声道混音和音频监听。屏幕采集已有声音时，关闭重复的桌面音频。
      </p>
      <p>所有人一起掉帧时，先看 OBS 统计中的渲染延迟、编码跳帧和网络丢帧。</p>
    </details>
  );
}

type Listener = PlaybackStatusSummary["reports"][number];

export function AudienceMonitor({ listeners }: { listeners: Listener[] }) {
  if (!listeners.length) return null;
  const spread = estimateSpread(listeners);
  const lowFps = listeners.filter(
    ({ report }) =>
      report.fps !== null &&
      report.fps !== undefined &&
      report.state === "playing" &&
      report.fps < 18,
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
      {listeners.map((listener) => {
        const { memberId, nickname, report, liveStats: stats } = listener;
        const condition = listenerCondition(listener);
        const warn = !["播放中", "连接中", "待测量", "等待播放"].includes(
          condition,
        );
        return (
          <details
            key={memberId}
            className="room-disclosure"
            data-warning={warn}
          >
            <summary>
              <strong>{nickname}</strong>
              <span>{report.fps?.toFixed(0) ?? "—"} fps</span>
              <span>{condition}</span>
              <Icon name="chevron-down" size={16} />
            </summary>
            <dl>
              <div>
                <dt>视频</dt>
                <dd>{stats?.bitrateMbps?.toFixed(2) ?? "—"} Mbps</dd>
              </div>
              <div>
                <dt>节目声</dt>
                <dd>{stats?.audioKbps?.toFixed() ?? "—"} kbps</dd>
              </div>
              <div>
                <dt>解码</dt>
                <dd>{stats?.decodedFps?.toFixed() ?? "—"} fps</dd>
              </div>
              <div>
                <dt>缓冲</dt>
                <dd>{stats?.jitterBufferMs?.toFixed() ?? "—"} ms</dd>
              </div>
              <div>
                <dt>丢包</dt>
                <dd>{stats?.packetLossPercent?.toFixed(2) ?? "—"}%</dd>
              </div>
              <div>
                <dt>新增停顿</dt>
                <dd>{stats?.freezes ?? "—"}</dd>
              </div>
            </dl>
          </details>
        );
      })}
      {lowFps.length > 1 && lowFps.length === listeners.length && (
        <p role="status">多端同时低帧，请核对 OBS 实际输出帧率。</p>
      )}
    </section>
  );
}
