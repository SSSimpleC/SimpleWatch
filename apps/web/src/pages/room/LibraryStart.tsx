import { Link } from "react-router";
import type { MouseEventHandler } from "react";
import { Icon } from "../../components/Prism.js";

export type LibraryStartState =
  | "empty"
  | "scanning"
  | "unsupported"
  | "queued"
  | "unavailable";

export function LibraryStart({
  state,
  onManage,
  onBrowse,
  onRetry,
}: {
  state: LibraryStartState;
  onManage: MouseEventHandler<HTMLAnchorElement>;
  onBrowse: () => void;
  onRetry: () => void;
}) {
  const label = {
    empty: "片库还没有影片",
    scanning: "正在检片",
    queued: "节目尚未就绪",
    unsupported: "暂无可放映的影片",
    unavailable: "未能读取片库",
  }[state];
  const inspect = state === "scanning" || state === "unsupported";
  return (
    <section className="library-start" aria-label="准备放映">
      <h2 role="status">{label}</h2>
      <div>
        {state === "unavailable" ? (
          <button type="button" onClick={onRetry}>
            <Icon name="refresh" size={18} />
            重新读取
          </button>
        ) : state === "queued" ? (
          <button type="button" onClick={onBrowse}>
            <Icon name="list" size={18} />
            查看节目单
          </button>
        ) : (
          <Link
            to={inspect ? "/admin#media-title" : "/admin?view=home-library"}
            onClick={onManage}
          >
            <Icon name={inspect ? "film" : "home"} size={18} />
            {inspect ? "查看检片状态" : "从家庭片库添加"}
          </Link>
        )}
        {state === "queued" ? (
          <Link to="/admin?view=transfers" onClick={onManage}>
            <Icon name="transfer" size={18} />
            传输进度
          </Link>
        ) : inspect ? (
          <Link to="/admin?view=home-library" onClick={onManage}>
            <Icon name="home" size={18} />
            家庭片库
          </Link>
        ) : (
          <Link to="/admin#media-title" onClick={onManage}>
            <Icon name="upload" size={18} />
            上传影片
          </Link>
        )}
      </div>
    </section>
  );
}
