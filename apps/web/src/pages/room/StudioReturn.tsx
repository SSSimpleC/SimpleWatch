import { Link } from "react-router";
import type { MouseEventHandler } from "react";
import { Icon } from "../../components/Prism.js";
import { useStudioTransferProgress } from "../admin/studio-transfer.js";

// Upload updates affect this link only; neither the media element nor the
// presentation clock subscribes to progress. Keep file names in the studio.
export function StudioReturn({
  onReturn,
}: {
  onReturn: MouseEventHandler<HTMLAnchorElement>;
}) {
  const task = useStudioTransferProgress();
  const progress = task
    ? Math.min(
        100,
        Math.max(
          0,
          Math.floor((100 * task.uploaded) / Math.max(task.total, 1)),
        ),
      )
    : 0;
  const text = task
    ? {
        authorizing: "准备上传",
        uploading: progress < 100 ? "上传 " + progress + "%" : "确认上传",
        cancelling: "正在停止",
        processing: "上传完成",
        cancelled: "上传停止",
        failed: "上传中断",
      }[task.state]
    : "放映控制";
  const label = task ? "返回放映控制，" + text : "返回放映控制";
  return (
    <Link
      to={task ? "/admin#media-title" : "/admin"}
      onClick={onReturn}
      className="room-back"
      aria-label={label}
      title={label}
      data-transfer={task?.state}
    >
      <Icon
        name={
          !task
            ? "grid"
            : task.state === "processing"
              ? "check"
              : task.state === "failed"
                ? "alert"
                : "upload"
        }
        size={19}
      />
      <span>{text}</span>
      {task?.state === "uploading" && (
        <progress max={100} value={progress} aria-hidden="true" />
      )}
    </Link>
  );
}
