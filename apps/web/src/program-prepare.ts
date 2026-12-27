import type { ProgramQueue, ProgramQueueItem } from "@simplewatch/contracts";
import { api } from "./api.js";

export function canPrepareEpisode(item: ProgramQueueItem): boolean {
  if (item.mediaId !== null || !item.catalogVersionId) return false;
  if (item.preparationState === "pending") {
    return item.playbackState === "upcoming" && item.transferId === null;
  }
  return (
    item.preparationState === "evicted" &&
    (item.playbackState === "incomplete" ||
      item.playbackState === "upcoming" ||
      item.playbackState === "completed")
  );
}

export function prepareEpisodeLabel(item: ProgramQueueItem) {
  return item.preparationState === "pending" ? "提前准备" : "重新准备";
}

// A background refresh may bind a transfer without the Host editing the list.
// Only execute the exact request the Host approved.
export function samePreparation(
  item: ProgramQueueItem,
  latest: ProgramQueueItem,
): boolean {
  return (
    latest.id === item.id &&
    latest.queueId === item.queueId &&
    latest.catalogVersionId === item.catalogVersionId &&
    latest.transferId === item.transferId &&
    latest.pinned === item.pinned &&
    latest.playbackState === item.playbackState &&
    latest.preparationState === item.preparationState &&
    canPrepareEpisode(latest)
  );
}

function willPin(item: ProgramQueueItem): boolean {
  return (
    !item.pinned &&
    (item.playbackState === "upcoming" || item.playbackState === "completed")
  );
}

export function prepareEpisodePrompt(item: ProgramQueueItem) {
  const pin = willPin(item);
  if (item.preparationState === "pending") {
    return {
      title: pin ? "提前准备并置顶？" : "提前准备本集？",
      description:
        `准备《${item.displayName}》，不切换当前节目，也不改动观看进度。` +
        "本集会额外占用云端空间，空间不足时可能回收未受保护的缓存。" +
        (pin ? "可在节目单取消置顶。" : "保留原有置顶。"),
      confirm: pin ? "准备并置顶" : "提前准备",
    };
  }
  const protection = pin
    ? "完成后保留云端缓存，可在节目单取消置顶。"
    : item.playbackState === "incomplete"
      ? "仅当文件一致时才能沿用断点。"
      : "原有置顶保留。";
  return {
    title: pin ? "重新准备并置顶？" : "重新准备本集？",
    description:
      "从家庭片库重新传输《" +
      item.displayName +
      "》，不会切换当前节目。" +
      protection,
    confirm: pin ? "准备并置顶" : "重新准备",
  };
}

export function prepareEpisodeSuccess(item: ProgramQueueItem) {
  return willPin(item) ? "已提交准备请求，本集已置顶" : "已提交本集准备请求";
}

export function prepareEpisode(
  queue: ProgramQueue,
  item: ProgramQueueItem,
  csrf: string,
): Promise<ProgramQueue> {
  if (
    !csrf ||
    queue.state !== "active" ||
    item.queueId !== queue.id ||
    queue.currentItemId === item.id ||
    !canPrepareEpisode(item)
  )
    return Promise.reject(new Error("节目单已变化，请刷新后重试"));
  return api<ProgramQueue>(
    `/api/v1/admin/program/${queue.id}/items/${item.id}/prepare`,
    {
      method: "POST",
      headers: { "x-csrf-token": csrf },
      body: JSON.stringify({ expectedRevision: queue.revision }),
    },
  );
}
