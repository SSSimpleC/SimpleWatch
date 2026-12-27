import type {
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueItem,
} from "@simplewatch/contracts";
import { Link } from "react-router";
import type { MouseEventHandler } from "react";
import { Icon } from "../../components/Prism.js";

import { playbackStateLabel, programRelayStatus } from "../../room-program.js";

export function HostProgramQueue({
  controlsReady,
  program,
  transfers,
  loading,
  error,
  pendingItemId,
  onActivate,
  onManage,
}: {
  readonly controlsReady: boolean;
  readonly program: ProgramQueue | null | undefined;
  readonly transfers: readonly EdgeTransfer[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly pendingItemId: string | null;
  readonly onManage?: MouseEventHandler<HTMLAnchorElement>;
  readonly onActivate: (
    item: ProgramQueueItem,
    trigger: HTMLButtonElement,
  ) => void;
}) {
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
            <span className="room-queue-count">{program?.items.length}</span>
          )}
        </h2>
        <Link className="room-light-action" to="/admin" onClick={onManage}>
          整理片库 <Icon name="chevron-right" size={16} />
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
      {!loading && !error && (!program || program.items.length === 0) && (
        <p className="room-program-notice">
          从家庭片库加入影片后，就能在这里切换下一集。
        </p>
      )}
      {program && program.items.length > 0 && (
        <ol className="room-program-rundown">
          {program.items.map((item) => {
            const relay = programRelayStatus(item, transfers);
            const current = item.id === program.currentItemId;
            const pending = item.id === pendingItemId;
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
                      {playbackStateLabel(item.playbackState)}
                      {item.watchCoverage
                        ? " · " +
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
                <button
                  type="button"
                  className="room-program-action"
                  aria-describedby={`program-film-${item.id}`}
                  disabled={!canActivate || !controlsReady}
                  onClick={(event) => onActivate(item, event.currentTarget)}
                >
                  {current
                    ? "当前节目"
                    : pending
                      ? "切换中"
                      : canActivate
                        ? "切到此片"
                        : "等待就绪"}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
