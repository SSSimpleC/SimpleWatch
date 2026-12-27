import { memo, useLayoutEffect, useRef } from "react";
import type { ProgramQueueItem } from "@simplewatch/contracts";
import type { MediaItem } from "../../api.js";
import { formatMediaTime } from "../../room-program.js";
import { filmOption } from "./film-search.js";

interface Choices {
  current: string;
  hasSource: boolean;
  ready: boolean;
  loading: boolean;
  readingQueue: boolean;
  failed: boolean;
  queueChoices: readonly ProgramQueueItem[];
  mediaChoices: readonly MediaItem[] | undefined;
}

// A stable DOM control keeps keyboard navigation and the native popup
// independent of playback time. Resolve actions against committed props.
export function FilmSelect({
  onChoose,
  ...choices
}: Choices & { onChoose: (target: HTMLSelectElement) => void }) {
  const choose = useRef(onChoose);
  useLayoutEffect(() => {
    choose.current = onChoose;
  });
  return <FilmOptions {...choices} choose={choose} />;
}
const FilmOptions = memo(function FilmOptions({
  current,
  hasSource,
  ready,
  loading,
  readingQueue,
  failed,
  queueChoices,
  mediaChoices,
  choose,
}: Choices & { choose: { current: (target: HTMLSelectElement) => void } }) {
  return (
    <select
      aria-label="选择点播影片"
      disabled={!ready}
      value={current}
      onChange={(e) => choose.current(e.currentTarget)}
    >
      <option value="">{hasSource ? "从片库切换" : "选择片库影片"}</option>
      {queueChoices.length > 0 && (
        <optgroup label="节目单 · 选中即放映">
          {queueChoices.map((item) => (
            <option key={item.id} value={"queue:" + item.id}>
              {filmOption(item.displayName)}
              {item.playbackState === "incomplete" && item.watchCoverage
                ? item.watchCoverage.resumePositionSec
                  ? " · 继续 " +
                    formatMediaTime(item.watchCoverage.resumePositionSec)
                  : " · 从头放映"
                : ""}
            </option>
          ))}
        </optgroup>
      )}
      {Boolean(mediaChoices?.length) && (
        <optgroup label="云端片库 · 选择待播">
          {mediaChoices?.map((item) => (
            <option key={item.id} value={item.id}>
              {filmOption(item.displayName)}
            </option>
          ))}
        </optgroup>
      )}
      {loading && <option disabled>正在读取片库…</option>}
      {failed && <option disabled>片库暂不可用</option>}
      {mediaChoices?.length === 0 &&
        queueChoices.length === 0 &&
        !readingQueue && <option disabled>暂无可点播的影片</option>}
    </select>
  );
});
