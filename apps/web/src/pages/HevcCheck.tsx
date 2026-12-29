import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Prism.js";
import { probeAdvice, probeHevc, type HevcProbeResult } from "../hevc-probe.js";
import "./hevc-check.css";

const sampleLabels = {
  decoded: "已解码",
  failed: "未能解码",
  busy: "播放中，已跳过",
  unknown: "未能确认",
};
const offerLabels = {
  offered: "已提供 H.265",
  missing: "未提供 H.265",
  unknown: "未能确认",
};

export function HevcCheck() {
  const video = useRef<HTMLVideoElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const active = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<HevcProbeResult | null>(null);

  useEffect(() => {
    const leave = () => {
      active.current?.abort();
      active.current = null;
    };
    const pageHide = () => {
      leave();
      setRunning(false);
    };
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      leave();
    };
  }, []);

  async function toggle() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setRunning(false);
      return;
    }
    if (!video.current || !preview.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setResult(null);
    try {
      const next = await probeHevc(
        video.current,
        preview.current,
        controller.signal,
      );
      if (!controller.signal.aborted) setResult(next);
    } catch {
      if (!controller.signal.aborted)
        setResult({ sample: "unknown", offer: "unknown" });
    } finally {
      if (active.current === controller) {
        active.current = null;
        setRunning(false);
      }
    }
  }

  return (
    <section className="hevc-check" aria-labelledby="hevc-check-title">
      <div className="hevc-check__frame" aria-hidden="true">
        <Icon name="film" size={21} />
        <video
          ref={video}
          muted
          playsInline
          disablePictureInPicture
          disableRemotePlayback
          preload="none"
        />
        <canvas
          ref={preview}
          width={64}
          height={36}
          hidden={result?.sample !== "decoded"}
        />
      </div>
      <h2 id="hevc-check-title">H.265 兼容性</h2>
      <button
        type="button"
        className="button-quiet"
        onClick={() => void toggle()}
      >
        {running ? "取消检测" : result ? "重新检测" : "检测 H.265"}
      </button>
      <div className="hevc-check__status" role="status" aria-atomic="true">
        {result && (
          <dl>
            <div>
              <dt>1080p 样片</dt>
              <dd data-verdict={result.sample}>
                {sampleLabels[result.sample]}
              </dd>
            </div>
            <div>
              <dt>WebRTC 直播</dt>
              <dd data-verdict={result.offer}>{offerLabels[result.offer]}</dd>
            </div>
          </dl>
        )}
        <p className="sound-note">
          {running
            ? "正在检查无声样片和直播协商…"
            : result
              ? probeAdvice(result, navigator.userAgent)
              : "在本机检查无声样片和直播协商，不采集音视频，不上传结果。"}
        </p>
      </div>
    </section>
  );
}
