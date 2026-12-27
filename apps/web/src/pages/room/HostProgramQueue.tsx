import type {
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueItem,
} from "@simplewatch/contracts";
import { Link } from "react-router";
import type { MouseEventHandler } from "react";
import { Icon } from "../../components/Prism.js";

import {
  formatMediaTime,
  playbackStateLabel,
  programRelayStatus,
} from "../../room-program.js";

export function HostProgramQueue({
  controlsReady,
  filter,
  libraryAvailable,
  program,
  transfers,
  loading,
  error,
  pendingItemId,
  playingItemId,
  suspendedItemId,
  ended,
  playing,
  onShowCurrent,
  onActivate,
  onManage,
}: {
  readonly controlsReady: boolean;
  readonly filter: string;
  readonly libraryAvailable: boolean;
  readonly program: ProgramQueue | null | undefined;
  readonly transfers: readonly EdgeTransfer[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly pendingItemId: string | null;
  readonly playingItemId: string | null;
  readonly suspendedItemId: string | null;
  readonly ended: boolean;
  readonly playing: boolean;
  readonly onShowCurrent: () => void;
  readonly onManage?: MouseEventHandler<HTMLAnchorElement>;
  readonly onActivate: (
    item: ProgramQueueItem,
    trigger: HTMLButtonElement,
    restart?: boolean,
  ) => void;
}) {
  const rows = (program?.items ?? []).filter(
    ({ playbackState, displayName, position }) =>
      playbackState !== "removed" &&
      (!filter ||
        displayName.toLocaleLowerCase().includes(filter) ||
        String(position + 1).padStart(2, "0") === filter ||
        String(position + 1) === filter),
  );
  if (libraryAvailable && !error && !loading && !rows.length) return null;
  const held =
    program?.currentItemId &&
    program.items.some(
      (item) =>
        item.playbackState === "upcoming" &&
        ["pending", "evicted"].includes(item.preparationState),
    )
      ? program.items.find((item) => item.playbackState === "incomplete")
      : undefined;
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
        <Link className="room-light-action" to="/admin" onClick={onManage}>
          {program?.items.length ? "整理片库" : "去片库添加"}{" "}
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
      {held && (
        <p className="room-program-notice" role="status">
          第 {held.position + 1}{" "}
          项保留未完，下一集预取已暂停。看完或在片库整理该项后可继续预取。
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
            const suspended = item.id === suspendedItemId;
            const pending = item.id === pendingItemId;
            const resume =
              !current && !suspended
                ? item.watchCoverage?.resumePositionSec
                : null;
            const canActivate =
              !current &&
              item.preparationState === "ready" &&
              Boolean(item.mediaId) &&
              !pendingItemId;
            return (
              <li
                key={item.id}
                className={
                  "room-program-card tone-" +
                  relay.tone +
                  (current ? " current" : "")
                }
                aria-current={current ? "true" : undefined}
              >
                <span className="room-program-index">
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
                        : suspended
                          ? "直播前放映"
                          : item.playbackState === "current"
                            ? "上次放映"
                            : playbackStateLabel(item.playbackState)}
                      {item.watchCoverage
                        ? " · 已看 " +
                          Math.round(item.watchCoverage.coveredRatio * 100) +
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
                  </div>
                </div>
                <div className="room-episode-actions">
                  <button
                    type="button"
                    className="room-program-action"
                    aria-describedby={`program-film-${item.id}`}
                    disabled={(!current && !canActivate) || !controlsReady}
                    onClick={(event) =>
                      current
                        ? onShowCurrent()
                        : onActivate(item, event.currentTarget)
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
                        : canActivate
                          ? suspended
                            ? "恢复点播"
                            : resume
                              ? "继续 " + formatMediaTime(resume)
                              : item.playbackState === "completed"
                                ? "重新放映"
                                : item.watchCoverage
                                  ? "从头放映"
                                  : "开始放映"
                          : item.preparationState === "ready" && item.mediaId
                            ? "请稍候"
                            : relay.label}
                  </button>
                  {Boolean(resume) && (
                    <button
                      type="button"
                      className="room-restart"
                      disabled={!canActivate || !controlsReady}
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
}
