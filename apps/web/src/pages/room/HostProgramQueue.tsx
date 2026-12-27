import type {
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueItem,
} from "@simplewatch/contracts";
import { Link } from "react-router";
import {
  memo,
  useLayoutEffect,
  useRef,
  useMemo,
  type MouseEventHandler,
} from "react";
import { Icon } from "../../components/Prism.js";
import {
  canPrepareEpisode,
  prepareEpisodeLabel,
} from "../../program-prepare.js";

import {
  formatMediaTime,
  nextProgramItem,
  playbackStateLabel,
  programRelayStatus,
  programTransfer,
  type ProgramTransfers,
} from "../../room-program.js";
import "./host-program-queue.css";
import { filmMatcher } from "./film-search.js";

const activeTransfers = new Set<EdgeTransfer["state"]>([
  "queued",
  "leased",
  "validating",
  "uploading",
  "received",
  "processing",
]);

// Mirror PROGRAM_WINDOW: an evicted checkpoint alone takes no cache slot.
function prefetchPaused(
  items: readonly ProgramQueueItem[],
  transfers: ProgramTransfers,
  current?: ProgramQueueItem,
) {
  const upcoming = items.find(
    (item) =>
      item.playbackState === "upcoming" &&
      item.position > (current?.position ?? -1),
  );
  if (!upcoming || !["pending", "evicted"].includes(upcoming.preparationState))
    return false;
  let occupied = current ? 1 : 0;
  for (const item of items) {
    if (item.playbackState !== "incomplete") continue;
    const transfer = programTransfer(item, transfers);
    if (item.mediaId || (transfer && activeTransfers.has(transfer.state)))
      occupied++;
    if (occupied >= 2) return true;
  }
  return false;
}

type QueueProps = {
  readonly controlsReady: boolean;
  readonly filter: string;
  readonly libraryAvailable: boolean;
  readonly program: ProgramQueue | null | undefined;
  readonly transfers: ProgramTransfers;
  readonly transferUnavailable?: boolean;
  readonly loading: boolean;
  readonly error: unknown;
  readonly pendingItemId: string | null;
  readonly playingItemId: string | null;
  readonly suspendedItemId: string | null;
  readonly ended: boolean;
  readonly playing: boolean;
  readonly onPrepare?: (item: ProgramQueueItem) => void;
  readonly preparingId?: string | null;
  readonly preparationNotice?: {
    id: string;
    message: string;
    failed: boolean;
  } | null;
  readonly onShowCurrent: () => void;
  readonly onManage?: MouseEventHandler<HTMLAnchorElement>;
  readonly onActivate: (
    item: ProgramQueueItem,
    trigger: HTMLButtonElement,
    restart?: boolean,
  ) => void;
};

// The player clock can tick several times a second. Only render the list
// when its actual data or button states change. Actions still belong to
// the latest committed render, including revision and confirmation guards.
export function HostProgramQueue(props: QueueProps) {
  const actions = useRef(props);
  useLayoutEffect(() => {
    actions.current = props;
  });
  const stable = useMemo(
    () =>
      ({
        onActivate: (...args) => actions.current.onActivate(...args),
        onShowCurrent: () => actions.current.onShowCurrent(),
        onManage: (event) => actions.current.onManage?.(event),
        onPrepare: (item) => actions.current.onPrepare?.(item),
      }) satisfies Required<
        Pick<
          QueueProps,
          "onActivate" | "onShowCurrent" | "onManage" | "onPrepare"
        >
      >,
    [],
  );
  const { onPrepare, onManage, ...data } = props;
  return (
    <QueueRows
      {...data}
      onActivate={stable.onActivate}
      onShowCurrent={stable.onShowCurrent}
      {...(onPrepare ? { onPrepare: stable.onPrepare } : {})}
      {...(onManage ? { onManage: stable.onManage } : {})}
    />
  );
}

const QueueRows = memo(function QueueRows({
  controlsReady,
  filter,
  libraryAvailable,
  program,
  transfers,
  transferUnavailable,
  loading,
  error,
  pendingItemId,
  playingItemId,
  suspendedItemId,
  ended,
  playing,
  onShowCurrent,
  onActivate,
  onPrepare,
  preparingId,
  preparationNotice,
  onManage,
}: QueueProps) {
  const items = program?.items ?? [];
  const matches = filmMatcher(filter);
  const rows = items.filter(
    ({ playbackState, displayName, position }) =>
      playbackState !== "removed" && matches(displayName, position),
  );
  if (libraryAvailable && !error && !loading && !rows.length) return null;
  const active = items.find(
    (item) =>
      item.id === program?.currentItemId && item.playbackState === "current",
  );
  const next =
    ended && !loading && !error
      ? nextProgramItem(program, playingItemId)
      : undefined;
  const held = !loading && !error && prefetchPaused(items, transfers, active);
  return (
    <section
      className="room-program-queue"
      aria-labelledby="room-program-title"
      aria-busy={loading}
    >
      <header className="room-section-heading">
        <h2 id="room-program-title">
          <Icon name="list" size={21} />
          节目单
          {Boolean(program?.items.length) && (
            <span className="room-queue-count">{rows.length}</span>
          )}
        </h2>
        <Link
          className="room-light-action"
          to={
            program?.items.length
              ? "/admin#program-title"
              : "/admin?view=home-library"
          }
          onClick={onManage}
        >
          {program?.items.length ? "整理节目单" : "去片库添加"}{" "}
          <Icon name="chevron-right" size={16} />
        </Link>
      </header>
      {loading && (
        <p className="room-program-notice" role="status">
          正在读取节目单…
        </p>
      )}
      {Boolean(error) && (
        <p className="room-program-notice error" role="alert">
          节目单暂时不可用，稍后会自动重试。
        </p>
      )}
      {transferUnavailable && !error && (
        <p className="room-program-notice" role="status">
          传输进度暂时不可用，稍后会自动重试。
        </p>
      )}
      {held && (
        <p className="room-program-notice" role="status">
          未看完的影片占用了预取位置。可单独准备下一集，保留当前进度。
        </p>
      )}
      {!loading && !error && !rows.length && (
        <p className="room-program-notice">
          {filter ? "没有匹配的影片" : "节目单还没有影片"}
        </p>
      )}
      {rows.length > 0 && (
        <ol className="room-program-rundown">
          {rows.map((item) => {
            const relay = programRelayStatus(item, transfers);
            const current = item.id === playingItemId;
            const upNext = item === next;
            const suspended = item.id === suspendedItemId;
            const pending = item.id === pendingItemId;
            const resume =
              !current && !suspended
                ? item.watchCoverage?.resumePositionSec
                : null;
            const ready =
              item.preparationState === "ready" && Boolean(item.mediaId);
            const canPrepare =
              program?.state === "active" &&
              !current &&
              !suspended &&
              onPrepare &&
              canPrepareEpisode(item);
            const explicitRestart =
              !resume &&
              item.playbackState === "incomplete" &&
              Boolean(item.watchCoverage);
            const notice =
              preparationNotice?.id === item.id ? preparationNotice : null;
            const controlsLocked = !controlsReady || Boolean(pendingItemId);
            const needsAttention =
              !canPrepare &&
              Boolean(item.transferId) &&
              (relay.tone === "failed" || relay.tone === "blocked");
            return (
              <li
                key={item.id}
                className={
                  "room-program-card tone-" +
                  relay.tone +
                  (current ? " current" : "")
                }
                aria-current={current ? "true" : undefined}
                data-up-next={upNext || undefined}
                data-info-only={
                  (!current &&
                    !ready &&
                    !canPrepare &&
                    !upNext &&
                    !needsAttention) ||
                  undefined
                }
              >
                <span
                  className="room-program-index"
                  title={"节目单第 " + (item.position + 1) + " 项"}
                >
                  {current ? (
                    <Icon name="play" size={17} />
                  ) : (
                    String(item.position + 1).padStart(2, "0")
                  )}
                </span>
                <div className="room-program-copy">
                  <strong
                    id={`program-film-${item.id}`}
                    title={item.displayName}
                  >
                    {item.displayName}
                  </strong>
                  <div className="room-program-info">
                    <span>
                      {current
                        ? ended
                          ? "已播至片尾"
                          : playing
                            ? "正在放映"
                            : "已暂停"
                        : upNext
                          ? "下一集"
                          : suspended
                            ? "直播前放映"
                            : item.playbackState === "current"
                              ? "上次放映"
                              : playbackStateLabel(item.playbackState)}
                      {item.watchCoverage
                        ? " · 已看 " +
                          Math.floor(item.watchCoverage.coveredRatio * 100) +
                          "%"
                        : ""}
                    </span>
                    <span className="room-program-state" aria-live="polite">
                      <i />
                      {relay.label}
                    </span>
                    {relay.eta && relay.tone !== "ready" && (
                      <span>{relay.eta}</span>
                    )}
                    {item.pinned && <span>已置顶</span>}
                  </div>
                  {notice && (
                    <span
                      className={
                        notice.failed
                          ? "queue-feedback error"
                          : "queue-feedback"
                      }
                      role={notice.failed ? "alert" : "status"}
                    >
                      {notice.message}
                    </span>
                  )}
                </div>
                <div className="room-episode-actions">
                  {canPrepare ? (
                    <button
                      type="button"
                      className="room-program-action"
                      aria-describedby={`program-film-${item.id}`}
                      disabled={controlsLocked || Boolean(preparingId)}
                      onClick={() => onPrepare(item)}
                    >
                      {preparingId === item.id
                        ? "正在请求"
                        : prepareEpisodeLabel(item)}
                    </button>
                  ) : needsAttention ? (
                    <Link
                      className="room-light-action"
                      aria-describedby={`program-film-${item.id}`}
                      to="/admin?view=transfers"
                      onClick={onManage}
                    >
                      查看传输 <Icon name="chevron-right" size={16} />
                    </Link>
                  ) : (
                    <button
                      type="button"
                      className="room-program-action"
                      aria-describedby={`program-film-${item.id}`}
                      disabled={controlsLocked || (!current && !ready)}
                      onClick={(event) =>
                        current
                          ? onShowCurrent()
                          : onActivate(
                              item,
                              event.currentTarget,
                              explicitRestart,
                            )
                      }
                    >
                      {current
                        ? ended
                          ? "重新播放"
                          : playing
                            ? "回到画面"
                            : "继续播放"
                        : pending
                          ? "切换中"
                          : !ready
                            ? upNext
                              ? "尚未就绪"
                              : relay.label
                            : pendingItemId
                              ? "请稍候"
                              : suspended
                                ? "恢复点播"
                                : resume
                                  ? "继续 " + formatMediaTime(resume)
                                  : explicitRestart
                                    ? "从头放映"
                                    : upNext
                                      ? "播放下一集"
                                      : item.playbackState === "completed"
                                        ? "重新放映"
                                        : item.watchCoverage
                                          ? "从头放映"
                                          : "开始放映"}
                    </button>
                  )}
                  {ready && Boolean(resume) && (
                    <button
                      type="button"
                      className="room-restart"
                      disabled={controlsLocked || !ready}
                      aria-describedby={`program-film-${item.id}`}
                      onClick={(event) =>
                        onActivate(item, event.currentTarget, true)
                      }
                    >
                      从头播放
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
});
