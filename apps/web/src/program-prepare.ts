import type { ProgramQueue, ProgramQueueItem } from "@simplewatch/contracts";
import { api } from "./api.js";

export function canPrepareEpisode(item: ProgramQueueItem): boolean {
  return (
    item.preparationState === "evicted" &&
    item.mediaId === null &&
    Boolean(item.catalogVersionId) &&
    (item.playbackState === "incomplete" ||
      item.playbackState === "upcoming" ||
      item.playbackState === "completed")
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
  return willPin(item) ? "本集已置顶，等待传输" : "已请求重新准备本集";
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
