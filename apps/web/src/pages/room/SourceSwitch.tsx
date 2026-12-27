import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../components/Prism.js";
import type { MediaItem } from "../../api.js";

export function SourceSwitch({
  live,
  ready,
  picking,
  onPick,
  onLive,
}: {
  live: boolean;
  ready: boolean;
  picking: boolean;
  onPick: () => void;
  onLive: () => void;
}) {
  return (
    <div
      className="source-switch"
      role="group"
      aria-label="节目来源"
      data-live={live && !picking}
    >
      <button
        type="button"
        aria-label="选片"
        aria-pressed={!live || picking}
        onClick={onPick}
      >
        <Icon name="film" size={19} />
        选片
      </button>
      <button
        type="button"
        aria-label={live ? "直播控制" : "切换直播"}
        aria-pressed={live && !picking}
        disabled={!live && !ready}
        onClick={onLive}
      >
        <Icon name="radio" size={19} />
        直播
      </button>
    </div>
  );
}

interface PickerProps {
  ready: boolean;
  queue: ReactNode;
  library: readonly MediaItem[] | undefined;
  currentId?: string | undefined;
  loading: boolean;
  failed: boolean;
  error: string;
  status: string;
  restore: ReactNode;
  onRetry: () => void;
  onSelect: (id: string) => void;
  onClose: () => void;
  onStandby?: (() => void) | undefined;
}

/** Inline so the source switch stays reachable and the underlying share stays mounted. */
export function FilmPicker({
  ready,
  queue,
  library,
  currentId,
  loading,
  failed,
  error,
  status,
  restore,
  onRetry,
  onSelect,
  onClose,
  onStandby,
}: PickerProps) {
  const [term, search] = useState("");
  const root = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const query = term.trim().toLocaleLowerCase();
  const filtered = library?.filter((f) =>
    f.displayName.toLocaleLowerCase().includes(query),
  );
  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.isComposing ||
        (e.target instanceof HTMLInputElement && e.target.value !== "") ||
        e.defaultPrevented ||
        document.querySelector("dialog[open]")
      )
        return;
      e.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);
  return (
    <section
      className="film-picker"
      aria-label="选片面板"
      tabIndex={-1}
      ref={root}
    >
      <header className="room-section-heading">
        <h2>
          <Icon name="film" size={21} />
          选片
        </h2>
        {status && (
          <span className="film-tally" role="status">
            {status}
          </span>
        )}
        <button
          className="room-tool"
          type="button"
          aria-label="收起选片"
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </header>
      {restore}
      {error && (
        <p role="alert" className="room-error-line">
          {error}
        </p>
      )}
      {queue}
      <div className="film-library">
        <header className="room-section-heading">
          <h2>
            <Icon name="cloud" />
            云端片库
          </h2>
          {Boolean(library?.length) && (
            <label className="film-search">
              <Icon name="search" size={17} />
              <input
                type="search"
                aria-label="搜索片库"
                placeholder="搜索片名"
                value={term}
                onChange={(e) => search(e.target.value)}
              />
            </label>
          )}
        </header>
        {failed ? (
          <button type="button" className="room-light-action" onClick={onRetry}>
            <Icon name="refresh" size={16} />
            重试片库
          </button>
        ) : loading ? (
          <p role="status">正在读取片库…</p>
        ) : !filtered?.length ? (
          <p role="status">
            {query ? "没有匹配的影片" : "暂无其他可点播的影片"}
          </p>
        ) : (
          <ul className="film-results">
            {filtered.map((f) => (
              <li key={f.id}>
                <button
                  type="button"
                  title={f.displayName}
                  onClick={() => onSelect(f.id)}
                  aria-current={currentId === f.id}
                  disabled={!ready || currentId === f.id}
                >
                  <Icon name="film" size={18} />
                  <strong>{f.displayName}</strong>
                  {currentId === f.id ? (
                    <span>正在放映</span>
                  ) : (
                    <Icon name="chevron-right" size={18} />
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {onStandby && (
        <button
          className="room-light-action film-standby"
          type="button"
          disabled={!ready}
          onClick={onStandby}
        >
          <Icon name="arrow-left" size={17} />
          退出直播，回到待机
        </button>
      )}
    </section>
  );
}
