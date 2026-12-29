import { useRef, useState } from "react";
import { ApiError } from "../api.js";
import { Icon } from "./Prism.js";

export type RemoveVoice = (
  accountId: string,
  identity: string,
) => Promise<void>;

interface Props {
  account: string | null;
  identity?: string | undefined;
  name: string;
  removeVoice?: RemoveVoice | undefined;
  removeSeat?: (() => void) | undefined;
}

// Bind the confirmation to this particular participant connection, even if
// another tab takes over while the confirmation is showing.
export function MemberActions({
  account,
  identity,
  name,
  removeVoice,
  removeSeat,
}: Props) {
  const request = useRef(0);
  const [target, setTarget] = useState<string | null>(null);
  const [state, setState] = useState<
    "idle" | "pending" | "sent" | "error" | "changed"
  >("idle");
  const canRemove = account && identity && removeVoice;
  const changed = !!target && target !== identity;
  const stale = state === "changed" && !changed;
  if (!canRemove && !removeSeat && !changed) return null;
  async function remove() {
    if (
      !target ||
      !removeVoice ||
      !account ||
      target !== identity ||
      (state !== "idle" && state !== "error")
    )
      return;
    const revision = ++request.current;
    setState("pending");
    try {
      await removeVoice(account, target);
      if (request.current === revision) setState("sent");
    } catch (reason) {
      if (revision !== request.current) return;
      if (
        reason instanceof ApiError &&
        reason.code === "VOICE_TARGET_CHANGED"
      ) {
        setState("changed");
        return;
      }
      setState("error");
    }
  }
  return (
    <div className="member-actions">
      {target && target === identity && canRemove && state !== "changed" ? (
        <>
          <span role="status">
            {state === "sent"
              ? "已请求断开语音"
              : state === "error"
                ? "未能断开，请重试"
                : `将 ${name} 移出语音？`}
          </span>
          {state !== "sent" && (
            <div>
              <button
                type="button"
                disabled={state === "pending"}
                onClick={() => setTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={state === "pending"}
                className="member-danger"
                onClick={() => void remove()}
              >
                {state === "pending" ? "正在移出" : "确认移出语音"}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          {(changed || state === "changed") && (
            <span role="status">
              {!identity
                ? "对方已离开语音"
                : stale
                  ? "正在更新语音连接…"
                  : "语音连接已变更，请重新选择"}
            </span>
          )}
          <div>
            {canRemove && (
              <button
                type="button"
                disabled={stale}
                className="member-danger"
                aria-label={`将 ${name} 移出语音`}
                onClick={() => {
                  ++request.current;
                  setState("idle");
                  setTarget(identity);
                }}
              >
                <Icon name="hangup" size={17} />
                移出语音
              </button>
            )}
            {removeSeat && (
              <button
                type="button"
                className="member-danger"
                aria-label={`移出 ${name}`}
                aria-haspopup="dialog"
                onClick={removeSeat}
              >
                <Icon name="logout" size={17} />
                移出放映室
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
