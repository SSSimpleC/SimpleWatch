import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocation } from "react-router";
import { currentSessionGeneration } from "../session-generation.js";
import { SESSION_RELEASE_EVENT } from "../session-lifecycle.js";
import { Icon } from "./Prism.js";

interface Confirmation {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  readonly danger?: boolean;
  readonly requiredText?: string;
}
interface Request extends Confirmation {
  readonly finish: (accepted: boolean) => void;
  readonly generation: number;
  readonly path: string;
}

let pending: Request | null = null;
const listeners = new Set<() => void>();
function subscribe(update: () => void) {
  listeners.add(update);
  return () => {
    listeners.delete(update);
  };
}
function snapshot() {
  return pending;
}
function emit() {
  listeners.forEach((update) => update());
}

// Never queue confirmations behind one another: a second click is not consent.
export function confirmAction(options: Confirmation): Promise<boolean> {
  if (pending || !listeners.size) return Promise.resolve(false);
  const trigger = document.activeElement;
  return new Promise((resolve) => {
    const request: Request = {
      ...options,
      generation: currentSessionGeneration(),
      path: window.location.href,
      finish(accepted) {
        if (pending !== request) return;
        pending = null;
        emit();
        const current = () =>
          request.generation === currentSessionGeneration() &&
          request.path === window.location.href;
        resolve(accepted && current());
        // Native dialog.close cannot restore a control that is still disabled
        // by the pending mutation guard. Let its owner render first. Never
        // steal focus from another interaction or a replacement dialog.
        if (!accepted && trigger instanceof HTMLElement) {
          requestAnimationFrame(() => {
            if (
              !pending &&
              current() &&
              trigger.isConnected &&
              document.activeElement === document.body
            )
              trigger.focus({ preventScroll: true });
          });
        }
      },
    };
    pending = request;
    emit();
  });
}

export function ConfirmationLayer() {
  const request = useSyncExternalStore(subscribe, snapshot, () => null);
  const location = useLocation();
  useEffect(() => {
    const cancel = () => pending?.finish(false);
    window.addEventListener(SESSION_RELEASE_EVENT, cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener(SESSION_RELEASE_EVENT, cancel);
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [location.key]);
  return request ? <ConfirmationSheet request={request} /> : null;
}

function ConfirmationSheet({ request }: { request: Request }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState("");
  const matches =
    request.requiredText === undefined || text === request.requiredText;
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    cancelRef.current?.focus({ preventScroll: true });
    return () => dialog.close();
  }, [request]);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="sw-confirm-title"
      aria-describedby="sw-confirm-details"
      className="sw-confirm glass"
      onCancel={(event) => {
        event.preventDefault();
        request.finish(false);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) request.finish(false);
      }}
    >
      <div
        className="sw-confirm__body"
        data-danger={request.danger || undefined}
      >
        <span className="sw-confirm__symbol">
          <Icon name={request.danger ? "alert" : "info"} size={23} />
        </span>
        <h2 id="sw-confirm-title">{request.title}</h2>
        <p id="sw-confirm-details">{request.message}</p>
        {request.requiredText !== undefined && (
          <label className="sw-confirm__challenge">
            <span>
              输入 <b>{request.requiredText}</b> 确认
            </span>
            <input
              value={text}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              onChange={(e) => setText(e.currentTarget.value)}
            />
          </label>
        )}
        <div className="sw-confirm__actions">
          <button
            ref={cancelRef}
            type="button"
            className="button-quiet"
            onClick={() => request.finish(false)}
          >
            取消
          </button>
          <button
            type="button"
            disabled={!matches}
            className={request.danger ? "button-danger" : "button-primary"}
            onClick={() => {
              if (matches) request.finish(true);
            }}
          >
            {request.confirm}
          </button>
        </div>
      </div>
    </dialog>
  );
}
