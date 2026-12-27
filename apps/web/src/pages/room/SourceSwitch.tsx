import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { filmMatcher } from "./film-search.js";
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
      data-live={live}
    >
      <button
        type="button"
        aria-label="选片"
        aria-pressed={!live}
        aria-expanded={picking}
        aria-controls={picking ? "film-picker" : undefined}
        onClick={onPick}
      >
        <Icon name="film" size={19} />
        选片
      </button>
      <button
        type="button"
        aria-label={live ? "直播控制" : "切换直播"}
        aria-pressed={live}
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
  queue: (filter: string, hasLibraryMatches: boolean) => ReactNode;
  hasQueue: boolean;
  library: readonly MediaItem[] | undefined;
  currentId?: string | undefined;
  loading: boolean;
  failed: boolean;
  error: string;
  status: string;
  restore: ReactNode;
  onRetry: () => void;
  onSelect: (id: string, trigger: HTMLElement) => void;
  onClose: () => void;
  onStandby?: (() => void) | undefined;
}

/** Inline so the source switch stays reachable and the underlying share stays mounted. */
export function FilmPicker({
  ready,
  queue,
  hasQueue,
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
  const searchBox = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const query = term.trim().toLocaleLowerCase();
  const filtered = useMemo(() => {
    if (!query) return library;
    const matches = filmMatcher(query);
    return library?.filter((f) => matches(f.displayName));
  }, [library, query]);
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
      id="film-picker"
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
          className="room-light-action picker-return"
          type="button"
          onClick={onClose}
        >
          <Icon name="arrow-left" size={16} />
          {onStandby ? "返回直播" : currentId ? "返回画面" : "收起选片"}
        </button>
      </header>
      {restore}
      {error && (
        <p role="alert" className="room-error-line">
          {error}
        </p>
      )}
      {(hasQueue || Boolean(library?.length)) && (
        <div className="film-search">
          <Icon name="search" size={17} />
          <input
            ref={searchBox}
            type="search"
            aria-label="搜索片库"
            placeholder={hasQueue ? "片名、集数或 #序号" : "片名或集数"}
            aria-description={
              hasQueue
                ? "例如第8集，或输入 #2 查找节目单第二项"
                : "可输入片名或集数"
            }
            value={term}
            onChange={(e) => search(e.target.value)}
          />
          {query && (
            <button
              className="film-clear room-light-action"
              type="button"
              onClick={() => {
                search("");
                searchBox.current?.focus({ preventScroll: true });
              }}
              aria-label="清空搜索"
            >
              <Icon name="x" size={18} />
            </button>
          )}
        </div>
      )}
      {queue(query, Boolean(filtered?.length))}
      {(failed || loading || Boolean(filtered?.length)) && (
        <div className="film-library">
          <header className="room-section-heading">
            <h2>
              <Icon name="cloud" />
              云端片库
            </h2>
          </header>
          {failed ? (
            <button
              type="button"
              className="room-light-action"
              onClick={onRetry}
            >
              <Icon name="refresh" size={16} />
              重试片库
            </button>
          ) : loading ? (
            <p role="status">正在读取片库…</p>
          ) : filtered?.length ? (
            <ul className="film-results">
              {filtered.map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    title={f.displayName}
                    onClick={(event) => onSelect(f.id, event.currentTarget)}
                    aria-current={currentId === f.id}
                    disabled={!ready || currentId === f.id}
                  >
                    <Icon name="film" size={18} />
                    <strong>{f.displayName}</strong>
                    {currentId === f.id ? (
                      <span>正在放映</span>
                    ) : (
                      <span>开始放映</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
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
