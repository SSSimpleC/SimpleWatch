import { useEffect, useRef } from "react";
import type {
  PlaybackStatusSummary,
  RoomSnapshot,
} from "@simplewatch/contracts";
import { Icon } from "../../components/Prism.js";
import { followStripControl } from "../../components/strip-flyout.js";

import { revealReport } from "./reveal-report.js";

type Receipt = PlaybackStatusSummary["reports"][number];
type Report = Receipt["report"];
type Condition = { label: string; tone: "ready" | "wait" | "help" };

function classify(report: Report, playing: boolean): Condition {
  switch (report.state) {
    case "user-action-required":
      return playing
        ? { label: "等待跟随播放", tone: "help" }
        : { label: "等待开播", tone: "wait" };
    case "error":
      return { label: "播放遇到问题", tone: "help" };
    case "reconnecting":
      return { label: "正在重连", tone: "wait" };
    case "waiting-metadata":
      return { label: "正在载入", tone: "wait" };
    case "seeking":
      return { label: "定位中", tone: "wait" };
    case "buffering":
      return { label: "缓冲中", tone: "wait" };
  }
  if ((report.readyState ?? 0) < 2 || report.videoFrames === 0)
    return { label: "等待画面", tone: "wait" };
  if ((report.state === "playing") !== playing)
    return { label: "正在同步", tone: "wait" };
  if (
    report.positionSec != null &&
    report.targetSec != null &&
    Math.abs(report.targetSec - report.positionSec) > 0.5
  )
    return { label: "进度有偏差", tone: "wait" };
  if (
    report.videoFrames == null ||
    report.positionSec == null ||
    report.targetSec == null
  )
    return { label: "画面待确认", tone: "wait" };
  return { label: playing ? "播放中" : "已就绪", tone: "ready" };
}

/** Inform the host, never command the whole room based on a single client. */
export function viewerReadiness(
  snapshot: Pick<
    RoomSnapshot,
    "members" | "mode" | "media" | "revision" | "transport"
  >,
  summary: PlaybackStatusSummary | null,
  now: number,
) {
  if (snapshot.mode !== "vod" || !snapshot.media) return [];
  const at = Math.max(summary?.serverNowMs ?? 0, now);
  const receipts = new Map<string, Receipt>();
  for (const receipt of summary?.reports ?? []) {
    const { report, receivedAtMs } = receipt;
    // At the 2 s cadence, four missed reports are stale. Never carry
    // "ready" across a seek, an episode change or a reassigned seat.
    if (
      report.mode !== "vod" ||
      report.revision !== snapshot.revision ||
      report.mediaId !== snapshot.media.id ||
      at - receivedAtMs >= 8000 ||
      receivedAtMs > at
    )
      continue;
    const previous = receipts.get(receipt.memberId);
    if (!previous || previous.receivedAtMs < receivedAtMs)
      receipts.set(receipt.memberId, receipt);
  }
  return snapshot.members
    .filter((m) => m.role === "member" && m.online)
    .map((m) => {
      const receipt = receipts.get(m.id);
      const condition: Condition = receipt
        ? classify(receipt.report, snapshot.transport?.state === "playing")
        : { label: "待确认", tone: "wait" };
      return { id: m.id, name: m.nickname, ...condition };
    });
}

export function ViewerReadiness({
  snapshot,
  reports,
  now,
}: {
  snapshot: RoomSnapshot;
  reports: PlaybackStatusSummary | null;
  now: number;
}) {
  const seats = viewerReadiness(snapshot, reports, now);
  const report = useRef<HTMLDetailsElement>(null);
  const hasSeats = seats.length > 0;
  useEffect(() => {
    const node = report.current;
    const summary = node?.querySelector("summary");
    const list = node?.querySelector("ul");
    if (!node || !summary || !list) return;
    const isFloating = () =>
      node.open && window.getComputedStyle(list).position === "absolute";
    const outside = (event: Event) => {
      if (
        event.target instanceof Node &&
        !node.contains(event.target) &&
        isFloating()
      )
        node.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !isFloating())
        return;
      event.preventDefault();
      node.open = false;
      summary.focus({ preventScroll: true });
    };
    let detach: (() => void) | undefined;
    function stop() {
      detach?.();
      document.removeEventListener("click", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    }
    const toggle = () => {
      stop();
      if (!node.open) return;
      revealReport(node);
      detach = followStripControl(summary, list);
      document.addEventListener("click", outside);
      document.addEventListener("focusin", outside);
      document.addEventListener("keydown", escape);
    };
    node.addEventListener("toggle", toggle);
    return () => {
      stop();
      node.removeEventListener("toggle", toggle);
    };
  }, [hasSeats]);
  if (!seats.length) return null;
  const waiting = seats.filter((s) => s.tone !== "ready");
  const issue = waiting.find((s) => s.tone === "help") ?? waiting[0];
  const playing = snapshot.transport?.state === "playing";
  return (
    <details className="viewer-readiness" ref={report}>
      <summary
        title={issue ? issue.name + " · " + issue.label : "查看观众播放状态"}
        aria-label={
          issue
            ? `观众播放状态，${issue.name}，${issue.label}`
            : playing
              ? "全员播放中"
              : "观众已就绪"
        }
      >
        <Icon name="activity" size={18} />
        <span data-tone={issue?.tone ?? "ready"}>
          {issue ? (
            <>
              <span className="readiness-name">
                {issue.name}
                <span aria-hidden="true"> · </span>
              </span>
              {issue.label}
            </>
          ) : playing ? (
            "全员播放中"
          ) : (
            "观众已就绪"
          )}
        </span>
        <Icon name="chevron-down" size={17} />
      </summary>
      <ul aria-label="各席播放状态">
        {seats.map((s) => (
          <li key={s.id}>
            <strong>{s.name}</strong>
            <span data-tone={s.tone}>{s.label}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
