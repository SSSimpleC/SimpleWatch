import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import { adminQueryKeys } from "../../admin-data.js";
import type { MediaItem } from "../../api.js";
import { Icon } from "../../components/Prism.js";
import { SESSION_RELEASE_EVENT } from "../../session-lifecycle.js";
import { useSession } from "../../store.js";
import {
  labelError,
  createSubtitleDraft,
  subtitleLabel,
  subtitleLanguage,
  subtitleLanguages,
  type SubtitleLanguage,
} from "./subtitle-upload.js";
import "./subtitle-upload.css";

type Draft = NonNullable<ReturnType<typeof createSubtitleDraft>>;

export function useSubtitleUpload(
  route: string,
  notify: (message: string) => void,
) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const active = useRef<Draft | null>(null);

  function release() {
    active.current?.release();
    active.current = null;
    setDraft(null);
  }

  useLayoutEffect(() => {
    const unsubscribe = useSession.subscribe(() => {
      if (active.current && !active.current.current()) release();
    });
    window.addEventListener(SESSION_RELEASE_EVENT, release);
    window.addEventListener("pagehide", release);
    return () => {
      unsubscribe();
      window.removeEventListener(SESSION_RELEASE_EVENT, release);
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [route]);

  function open(media: MediaItem, file: File) {
    if (active.current) return;
    const task = createSubtitleDraft(media, file);
    if (!task) return;
    active.current = task;
    notify("");
    setDraft(task);
  }

  return {
    open,
    busy: !!draft,
    dialog: draft && (
      <SubtitleDialog
        draft={draft}
        finish={(message) => {
          if (active.current !== draft) return;
          if (message && draft.current()) notify(message);
          release();
        }}
      />
    ),
  };
}

function SubtitleDialog({
  draft,
  finish,
}: {
  draft: Draft;
  finish: (message?: string) => void;
}) {
  const { media, file } = draft;
  const client = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [language, setLanguage] = useState(() => subtitleLanguage(file.name));
  const [custom, setCustom] = useState<string>();
  const label = custom ?? subtitleLabel(language, media.subtitles);
  const error = labelError(label, media.subtitles);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function submit() {
    if (locked.current || error) return;
    if (!draft.current()) return finish();
    locked.current = true;
    setBusy(true);
    const message = await draft.submit(language, label);
    if (!draft.current()) return finish();
    finish(message);
    void client.invalidateQueries({ queryKey: adminQueryKeys.media });
  }

  const cancel = () => {
    if (!locked.current) finish();
  };

  return (
    <dialog
      ref={dialog}
      className="sw-confirm glass"
      aria-labelledby="subtitle-title"
      aria-describedby="subtitle-target"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <form
        className="sw-confirm__body studio-subtitle-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id="subtitle-title">
          <Icon name="subtitles" size={24} />
          添加字幕
        </h2>
        <p id="subtitle-target">
          <strong>
            影片：<bdi>{media.displayName}</bdi>
          </strong>
          <span>
            字幕：<bdi>{file.name}</bdi>
          </span>
        </p>
        <label className="sw-confirm__challenge">
          字幕语言
          <select
            value={language}
            disabled={busy}
            onChange={(event) =>
              setLanguage(event.currentTarget.value as SubtitleLanguage)
            }
          >
            {Object.entries(subtitleLanguages).map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="sw-confirm__challenge">
          显示名称
          <input
            value={label}
            required
            maxLength={80}
            disabled={busy}
            autoComplete="off"
            onChange={(event) => setCustom(event.currentTarget.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="sw-confirm__actions">
          <button
            className="button-quiet"
            type="button"
            disabled={busy}
            onClick={cancel}
          >
            取消
          </button>
          <button
            className="button-primary"
            type="submit"
            disabled={busy || !!error}
          >
            {busy ? "正在提交…" : "上传字幕"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
