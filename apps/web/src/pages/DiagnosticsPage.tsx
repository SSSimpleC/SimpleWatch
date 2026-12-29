import { useEffect, useRef, useState } from "react";

import { Icon } from "../components/Prism.js";
import { PLAYER_BUILD } from "../player-build.js";
import {
  browserReportStorage,
  type buildPlayerReport,
  readPlayerReportStorage,
  serializePlayerReport,
} from "../player-report.js";
import { SoundNavigation, useSoundAccount } from "./SettingsPage.js";
import { HevcCheck } from "./HevcCheck.js";

function captureSnapshot() {
  const report = serializePlayerReport({
    buildId: PLAYER_BUILD,
    online: navigator.onLine,
    visibility: document.visibilityState,
    ...readPlayerReportStorage(browserReportStorage()),
  });
  // Render the same bounded allowlist that is safe to copy, never raw storage.
  const snapshot = JSON.parse(report) as ReturnType<typeof buildPlayerReport>;
  return { report, snapshot };
}

function numberWithUnit(value: unknown, unit: string, precision = 0) {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Number(value.toFixed(precision))}${unit}`
    : "—";
}

function PlaybackTrace({ values }: { values: readonly number[] }) {
  if (values.length < 2) return null;
  const ceiling = Math.max(...values, 1);
  const path = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 500;
      const y = 76 - (value / ceiling) * 68;
      return `${index === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
  return (
    <figure className="health-trace">
      <figcaption>
        <span>
          缓冲 {numberWithUnit(Math.min(...values), "", 1)}–
          {numberWithUnit(Math.max(...values), " s", 1)}
        </span>
        <span>最近 {values.length} 次采样</span>
      </figcaption>
      <svg
        viewBox="0 0 500 82"
        preserveAspectRatio="none"
        role="img"
        aria-label={`缓冲采样，最少 ${Math.min(...values).toFixed(1)} 秒，最多 ${Math.max(...values).toFixed(1)} 秒`}
      >
        <defs>
          <linearGradient id="health-trace-fade" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity=".23" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${path} L500,82 L0,82 Z`} fill="url(#health-trace-fade)" />
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          vectorEffect="non-scaling-stroke"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    </figure>
  );
}

export function DiagnosticsPage() {
  // Keep offline and direct-link reports available without waiting for auth.
  useSoundAccount();
  const [{ snapshot, report }, setSnapshot] = useState(captureSnapshot);
  const [copied, setCopied] = useState(false);
  const [fallbackReport, setFallbackReport] = useState("");
  const copyAttempt = useRef(0);
  const textField = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const refresh = () => {
      ++copyAttempt.current;
      setCopied(false);
      setFallbackReport("");
      setSnapshot(captureSnapshot());
    };
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      ++copyAttempt.current;
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 3000);
    return () => window.clearTimeout(timeout);
  }, [copied]);

  useEffect(() => {
    if (fallbackReport) {
      textField.current?.focus();
      textField.current?.select();
    }
  }, [fallbackReport]);

  async function copyReport() {
    const attempt = ++copyAttempt.current;
    try {
      await navigator.clipboard.writeText(report);
      if (attempt !== copyAttempt.current) return;
      setCopied(true);
      setFallbackReport("");
    } catch {
      if (attempt !== copyAttempt.current) return;
      setCopied(false);
      setFallbackReport(report);
      textField.current?.focus();
      textField.current?.select();
    }
  }

  const { trace } = snapshot;
  // Only values in the serialized, redacted snapshot are eligible for display.
  // The report's numeric projections are keyed dynamically; validate each value.
  const program: Record<string, unknown> = snapshot.program;
  const live: Record<string, unknown> = snapshot.live;
  const liveSource = snapshot.program.mode === "live";
  const recorded = new Date(snapshot.generatedAt).toLocaleTimeString("zh-CN", {
    hour12: false,
  });
  const metrics = liveSource
    ? [
        ["往返时间", numberWithUnit(live.rttMs, " ms")],
        ["丢包率", numberWithUnit(live.packetLossPercent, "%", 1)],
        [
          "实际显示帧率",
          numberWithUnit(live.renderedFramesPerSecond, " fps", 1),
        ],
        ["接收码率", numberWithUnit(live.bitrateMbps, " Mbps", 2)],
      ]
    : [
        ["同步偏差", numberWithUnit(program.syncDeltaMs, " ms")],
        ["往返时间", numberWithUnit(program.clockRttMs, " ms")],
        ["前方缓冲", numberWithUnit(program.bufferedAheadSec, " s", 1)],
        ["卡顿次数", numberWithUnit(program.stalls, " 次")],
      ];
  const hasMetrics = metrics.some(([, value]) => value !== "—");
  const buffered = liveSource
    ? []
    : trace
        .map((entry) => entry.bufferedAheadSec)
        .filter(
          (value): value is number => typeof value === "number" && value >= 0,
        );

  return (
    <main className="sound-space">
      <SoundNavigation />
      <section className="sound-inner" aria-labelledby="connection-title">
        <header className="sound-heading">
          <h1 id="connection-title">连接诊断</h1>
          <button
            className="button-primary health-copy"
            type="button"
            onClick={() => void copyReport()}
          >
            <Icon name={copied ? "check" : "copy"} size={18} />
            <span aria-live="polite">
              {copied ? "已复制脱敏报告" : "复制脱敏报告"}
            </span>
          </button>
        </header>
        {fallbackReport && (
          <section className="health-fallback">
            <p role="status">
              浏览器未允许自动复制。请手动复制下方已选中的报告。
            </p>
            <textarea
              ref={textField}
              aria-label="脱敏播放报告"
              readOnly
              value={fallbackReport}
              rows={6}
              onFocus={(event) => event.currentTarget.select()}
            />
          </section>
        )}
        <HevcCheck />
        <div className="sound-desk health-desk">
          <section
            className="sound-channel health-browser"
            aria-labelledby="device-status-title"
          >
            <header className="sound-channel__head">
              <span className="sound-icon">
                <Icon name="monitor" size={22} />
              </span>
              <h2 id="device-status-title">当前设备</h2>
            </header>
            <dl className="health-rows">
              <div>
                <dt>浏览器网络</dt>
                <dd role="status" data-online={snapshot.environment.online}>
                  <Icon name="wifi" size={18} />
                  {snapshot.environment.online ? "在线" : "离线"}
                </dd>
              </div>
              <div>
                <dt>播放器版本</dt>
                <dd>
                  {PLAYER_BUILD === "development"
                    ? "开发版"
                    : PLAYER_BUILD.slice(0, 12)}
                </dd>
              </div>
              <div>
                <dt>报告生成时间</dt>
                <dd>
                  <time dateTime={snapshot.generatedAt}>{recorded}</time>
                </dd>
              </div>
              {snapshot.program.codec &&
                snapshot.program.codec !== "unknown" && (
                  <div>
                    <dt>视频编码</dt>
                    <dd>{snapshot.program.codec.toUpperCase()}</dd>
                  </div>
                )}
            </dl>
            <p className="sound-note">
              报告不包含账户、房间或影片标识，仅保存在本机，不会自动上传。
            </p>
          </section>
          <section
            className="sound-channel health-playback"
            aria-labelledby="playback-status-title"
          >
            <header className="sound-channel__head">
              <span className="sound-icon">
                <Icon name="activity" size={22} />
              </span>
              <h2 id="playback-status-title">
                {liveSource ? "上次直播" : "播放快照"}
              </h2>
            </header>
            {hasMetrics || buffered.length >= 2 ? (
              <>
                {hasMetrics && (
                  <dl className="health-metrics">
                    {metrics.map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <PlaybackTrace values={buffered} />
                <p className="sound-note">
                  实时数据请在放映室的「播放诊断」中查看。
                </p>
              </>
            ) : (
              <div className="health-empty">
                <Icon name="film" size={26} />
                <h3>暂无播放记录</h3>
                <p className="sound-note">
                  在此标签页观看影片或直播后，可在这里查看最近一次播放快照。
                </p>
              </div>
            )}
          </section>
        </div>
        <details className="health-report">
          <summary>
            <Icon name="list" size={20} />
            <span>查看脱敏报告</span>
            <Icon name="chevron-down" size={19} />
          </summary>
          <pre tabIndex={0} aria-label="脱敏报告原文">
            {report}
          </pre>
        </details>
      </section>
    </main>
  );
}
