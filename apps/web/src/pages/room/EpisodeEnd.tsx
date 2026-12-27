import type { ProgramQueueItem } from "@simplewatch/contracts";
import { Icon } from "../../components/Prism.js";
import {
  canPrepareEpisode,
  prepareEpisodeLabel,
} from "../../program-prepare.js";
import {
  formatMediaTime,
  programRelayStatus,
  type ProgramTransfers,
} from "../../room-program.js";
import "./episode-end.css";

interface Props {
  next: ProgramQueueItem | undefined;
  transfers: ProgramTransfers;
  locked: boolean;
  onReplay: () => void;
  onPick: () => void;
  onPrepare?: ((item: ProgramQueueItem) => void) | undefined;
  preparingId?: string | null;
  notice?: { id: string; failed: boolean; message: string } | null;
  onNext: (item: ProgramQueueItem, trigger: HTMLButtonElement) => void;
}

// No timer and no speculative loading of the next movie. Only the Host's
// explicit action can replace the programme, using the same room command.
export function EpisodeEnd({
  next,
  transfers,
  locked,
  onReplay,
  onPick,
  onPrepare,
  preparingId,
  notice,
  onNext,
}: Props) {
  const status = next ? programRelayStatus(next, transfers) : null;
  const ready = next && status?.tone === "ready";
  const prepare = next && onPrepare && canPrepareEpisode(next);
  const failed = notice?.failed && notice.id === next?.id;
  const resume = next?.watchCoverage?.resumePositionSec;
  const restart =
    next?.playbackState === "incomplete" && next.watchCoverage && !resume;
  const name =
    prepare && next && !failed
      ? preparingId === next.id
        ? "正在请求"
        : prepareEpisodeLabel(next)
      : !ready
        ? "去选片"
        : resume
          ? "继续 " + formatMediaTime(resume)
          : restart
            ? "从头放映"
            : "播放下一集";
  return (
    <section className="episode-end" aria-label="片尾操作">
      {next && status && (
        <div className="episode-end__title" id="episode-successor">
          <span>
            下一集
            {!ready &&
              " · " + (failed ? "准备未确认" : (status.eta ?? status.label))}
          </span>
          <strong title={next.displayName}>{next.displayName}</strong>
        </div>
      )}
      <div className="episode-end__actions">
        <button type="button" disabled={locked} onClick={onReplay}>
          <Icon name="repeat" size={17} />
          重播
        </button>
        <button
          type="button"
          aria-describedby={next ? "episode-successor" : undefined}
          disabled={locked || (Boolean(prepare) && Boolean(preparingId))}
          onClick={(event) =>
            ready && next
              ? onNext(next, event.currentTarget)
              : prepare && next && !failed
                ? onPrepare?.(next)
                : onPick()
          }
        >
          <Icon name={ready ? "play" : "list"} size={17} />
          {name}
        </button>
      </div>
    </section>
  );
}
