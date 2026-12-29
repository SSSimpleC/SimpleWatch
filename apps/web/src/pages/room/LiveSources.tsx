import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { LiveStatus } from "../../api.js";
import { privateTabMarked } from "../../capture-guard.js";
import { Icon } from "../../components/Prism.js";
import {
  LiveTabPublisher,
  supportsLiveTabPublisher,
  type LiveTabPublisherState,
} from "../../live-tab-publisher.js";
import { serializeMacScenes } from "../../obs-mac-scenes.js";
import { SESSION_RELEASE_EVENT } from "../../session-lifecycle.js";
import "./live-sources.css";

type SourceProps = {
  revision: number;
  authorize: (signal: AbortSignal) => Promise<{ url: string; token: string }>;
  publisher: RefObject<{ stop(): void } | null>;
  eligible: boolean;
  away?: boolean;
  onSharing: (active: boolean) => void;
  sourceType: LiveStatus["sourceType"];
  sourceState: LiveStatus["state"] | undefined;
};

export function tabShareControl(
  {
    eligible,
    sourceState,
    sourceType,
  }: Pick<SourceProps, "eligible" | "sourceState" | "sourceType">,
  interrupted: boolean,
) {
  const ready = eligible && sourceState === "offline" && !sourceType;
  return {
    ready,
    label: interrupted ? "重新共享标签页" : "共享节目标签页",
    notice: !interrupted
      ? ""
      : ready
        ? "房间连接已恢复。请重新选择节目标签页，并勾选共享音频。"
        : "房间连接或席位状态已变化，共享已停止。",
  };
}

export function LiveSources({
  revision,
  authorize,
  publisher,
  eligible,
  away = false,
  onSharing,
  sourceState,
  sourceType,
}: SourceProps) {
  const [phase, setPhase] = useState<LiveTabPublisherState | "interrupted">(
    "stopped",
  );
  const [failure, setFailure] = useState("");
  const released = useRef(false);
  const supported = privateTabMarked && supportsLiveTabPublisher();
  const active =
    phase === "selecting" || phase === "connecting" || phase === "live";
  const { ready, label, notice } = tabShareControl(
    { eligible, sourceState, sourceType },
    phase === "interrupted",
  );

  useLayoutEffect(() => {
    if (away && (phase === "selecting" || phase === "connecting")) {
      publisher.current?.stop();
      setFailure("已取消未完成的共享。请重新选择节目标签页。");
    }
  }, [away, phase, publisher]);

  useLayoutEffect(() => {
    if (sourceType === "obs" && publisher.current) {
      publisher.current.stop();
      setFailure("检测到 OBS 推流，标签页共享已停止。");
    }
  }, [publisher, sourceType]);

  useLayoutEffect(() => {
    if (!eligible && publisher.current) {
      // stop() synchronously releases the capture and reports "stopped".
      // Remember why it stopped, even once the socket has reconnected.
      publisher.current.stop();
      setPhase("interrupted");
    }
  }, [publisher, eligible]);

  useLayoutEffect(() => {
    released.current = false;
    const release = () => {
      released.current = true;
      publisher.current?.stop();
    };
    window.addEventListener("pagehide", release);
    window.addEventListener(SESSION_RELEASE_EVENT, release);
    return () => {
      window.removeEventListener("pagehide", release);
      window.removeEventListener(SESSION_RELEASE_EVENT, release);
      release();
    };
  }, [publisher, revision]);

  function start() {
    if (away || !ready || !supported || released.current || publisher.current)
      return;
    setFailure("");
    const owner = new LiveTabPublisher(authorize, (state, message) => {
      if (publisher.current !== owner) return;
      if (state === "failed" || state === "stopped") publisher.current = null;
      onSharing(state !== "failed" && state !== "stopped");
      setPhase(state);
      setFailure(message ?? "");
    });
    publisher.current = owner;
    void owner.start();
  }

  const note =
    phase === "selecting"
      ? "选择节目标签页，勾选「共享标签页音频」。"
      : phase === "connecting"
        ? "正在连接直播服务…"
        : phase === "live"
          ? "只在共享所选标签页。通话仍在独立语音频道。"
          : sourceState === "online" || sourceType === "obs"
            ? "已有推流。切换来源前请先停止当前推流。"
            : !supported
              ? "共享标签页需使用桌面版 Edge 或 Chrome，也可以用 OBS。"
              : !eligible
                ? "正在确认房间连接…"
                : sourceState !== "offline" || sourceType === "tab"
                  ? "正在确认直播信号…"
                  : "选择另一个节目标签页并共享音频，通话声不会混入。";

  return (
    <section className="publish-config relay-source" aria-label="直播来源">
      <header className="room-section-heading">
        <h2>
          <Icon name="monitor" size={21} />
          网页直播
        </h2>
        {active ? (
          <button
            className="room-light-action relay-share relay-stop"
            type="button"
            onClick={() => publisher.current?.stop()}
          >
            <Icon name="x" size={17} />
            停止网页直播
          </button>
        ) : (
          supported && (
            <button
              className="room-light-action relay-share"
              type="button"
              onClick={start}
              disabled={!ready}
            >
              <Icon name="monitor" size={17} />
              {label}
            </button>
          )
        )}
      </header>
      {(!notice || !ready) && (
        <p className="relay-note" role="status">
          {note}
        </p>
      )}
      {notice && (
        <p className="room-error-line" role="alert">
          {notice}
        </p>
      )}
      {failure && (
        <p className="room-error-line" role="alert">
          {failure}
        </p>
      )}
    </section>
  );
}

function macTemplate() {
  // The download is a fresh, muted collection. No local capture configuration,
  // WHIP URL or microphone source ever enters the file.
  const safari =
    /Safari\//.test(navigator.userAgent) &&
    !/Chrom(?:e|ium)\/|Edg\/|CriOS\//.test(navigator.userAgent);
  const blob = new Blob(
    [serializeMacScenes({ voiceApp: safari ? "safari" : "edge" })],
    { type: "application/json" },
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = "SimpleWatch-OBS-macOS.json";
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 15000);
}

export function IsolationGuide({
  platform,
}: {
  platform?: "macOS" | "Windows" | "Linux" | undefined;
}) {
  const [system, choose] = useState(
    () =>
      platform ??
      (/Windows/i.test(navigator.userAgent)
        ? "Windows"
        : /Linux/i.test(navigator.userAgent)
          ? "Linux"
          : "macOS"),
  );
  return (
    <details className="relay-guide">
      <summary>
        OBS 防回声设置 <Icon name="chevron-down" size={17} />
      </summary>
      <div className="relay-route">
        <span>
          <Icon name="film" size={18} />
          节目声
        </span>
        <Icon name="chevron-right" size={16} />
        <strong>OBS 推流</strong>
        <span>
          <Icon name="headphones" size={18} />
          通话声
        </span>
        <Icon name="chevron-right" size={16} />
        <strong>仅本机收听</strong>
      </div>
      <div role="group" className="relay-options" aria-label="OBS 运行系统">
        {(["macOS", "Windows", "Linux"] as const).map((os) => (
          <button
            key={os}
            type="button"
            aria-pressed={system === os}
            onClick={() => choose(os)}
          >
            {os}
          </button>
        ))}
      </div>
      {system === "macOS" ? (
        <>
          <ol>
            <li>
              用独立播放器打开节目，如 IINA 或 VLC。不要用通话的浏览器播放。
            </li>
            <li>
              在 OBS「场景集合 → 导入…」选择下方
              JSON，不是配置包。切到对应播放器的放映场景，为「整屏画面」选显示器，保持该声源静音。
            </li>
            <li>
              检查「节目声」指向播放器，只取消这一路的静音。关闭全局桌面音频和麦克风，不开启监听。
            </li>
          </ol>
          <button
            className="room-light-action relay-download"
            type="button"
            onClick={macTemplate}
          >
            <Icon name="download" size={18} />
            下载 Mac 场景集合
          </button>
        </>
      ) : system === "Windows" ? (
        <ol>
          <li>
            用独立播放器打开节目，通话留在 Edge。不要采集同一浏览器的全部声音。
          </li>
          <li>
            在 OBS 中关闭桌面音频和麦克风。保留画面，关闭画面源自带的音频采集。
          </li>
          <li>
            添加「应用程序音频采集（测试）」→「窗口」，只选独立播放器，不开启监听。
          </li>
        </ol>
      ) : (
        <ol>
          <li>
            本地影片：添加「媒体」，勾选「本地文件」并选片，关闭「循环」。
          </li>
          <li>
            禁用桌面音频和麦克风。「编辑 → 高级音频设置」只给节目源勾选音轨
            1，使用耳机监听节目。
          </li>
          <li>
            如要共享其他应用，须先用系统音频路由隔离节目声，不能采集整个桌面的混音。
          </li>
        </ol>
      )}
      <p className="relay-check">
        <Icon name="waveform" size={20} />
        暂停节目，让朋友说话。OBS 节目电平应保持不动；恢复播放后才应跳动。
      </p>
    </details>
  );
}
