import { useEffect, useRef } from "react";

import { Icon } from "../../components/Prism.js";
import type { DepartureDecision } from "../../room-program.js";

export function DepartureDecisionDialog({
  open,
  waiting,
  currentTitle,
  targetTitle,
  coveredRatio,
  returnFocus,
  onDecision,
  onCancel,
}: {
  readonly open: boolean;
  readonly waiting: boolean;
  readonly currentTitle: string;
  readonly targetTitle: string;
  readonly coveredRatio: number | null;
  readonly returnFocus: HTMLElement | null;
  readonly onDecision: (decision: DepartureDecision) => void;
  readonly onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      const frame = window.requestAnimationFrame(() =>
        cancelRef.current?.focus(),
      );
      return () => window.cancelAnimationFrame(frame);
    } else if (!open && dialog.open) {
      dialog.close();
      const frame = window.requestAnimationFrame(() => returnFocus?.focus());
      return () => window.cancelAnimationFrame(frame);
    }
  }, [open, returnFocus]);

  return (
    <dialog
      ref={dialogRef}
      className="departure-dialog"
      role="alertdialog"
      aria-labelledby="departure-dialog-title"
      aria-describedby="departure-dialog-copy"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <div className="departure-dialog-mark" aria-hidden="true">
        <Icon name="film" size={26} />
      </div>
      <h2 id="departure-dialog-title">这一集看完了吗？</h2>
      <p id="departure-dialog-copy">
        《{currentTitle || "当前影片"}》已观看{" "}
        <strong>
          {coveredRatio === null
            ? "不足 90%"
            : Math.floor(coveredRatio * 100) + "%"}
        </strong>
        。切换到《{targetTitle}》前，请选择如何保存观看进度。
      </p>
      <div className="departure-dialog-choices">
        <button
          type="button"
          disabled={waiting}
          onClick={() => onDecision("confirm-complete")}
        >
          <Icon name="check" size={20} />
          <span>确认已看完并切换</span>
        </button>
        <button
          type="button"
          className="button-primary"
          disabled={waiting}
          onClick={() => onDecision("continue-incomplete")}
        >
          <Icon name="clock" size={20} />
          <span>{waiting ? "正在确认当前进度…" : "保留未完并切换"}</span>
        </button>
      </div>
      <button
        type="button"
        ref={cancelRef}
        className="departure-dialog-cancel"
        onClick={onCancel}
      >
        取消，继续当前影片
      </button>
    </dialog>
  );
}
