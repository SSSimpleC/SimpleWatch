import type { EdgeTransfer, ProgramQueueItem } from "@simplewatch/contracts";
import { Icon } from "../../components/Prism.js";
import { formatMediaTime, programRelayStatus } from "../../room-program.js";
import "./episode-end.css";

interface Props {
  next: ProgramQueueItem | undefined;
  transfers: readonly EdgeTransfer[];
  locked: boolean;
  onReplay: () => void;
  onPick: () => void;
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
  onNext,
}: Props) {
  const status = next ? programRelayStatus(next, transfers) : null;
  const ready = next && status?.tone === "ready";
  const resume = next?.watchCoverage?.resumePositionSec;
  const restart =
    next?.playbackState === "incomplete" && next.watchCoverage && !resume;
  const name = !ready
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
          <span>下一集{!ready && " · " + (status.eta ?? status.label)}</span>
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
          disabled={locked}
          onClick={(event) =>
            ready && next ? onNext(next, event.currentTarget) : onPick()
          }
        >
          <Icon name={ready ? "play" : "list"} size={17} />
          {name}
        </button>
      </div>
    </section>
  );
}
