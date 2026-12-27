import { api, ApiError, readWithDeadline, type MediaItem } from "../../api.js";
import { currentSessionGeneration } from "../../session-generation.js";
import { useSession } from "../../store.js";

export const subtitleLanguages = {
  und: "未指定（其他）",
  "zh-CN": "简体中文",
  "zh-TW": "繁体中文",
  en: "英语",
  ja: "日语",
  ko: "韩语",
  fr: "法语",
  de: "德语",
  es: "西班牙语",
  pt: "葡萄牙语",
  it: "意大利语",
  ru: "俄语",
  th: "泰语",
};

export type SubtitleLanguage = keyof typeof subtitleLanguages;

const markers: [SubtitleLanguage, RegExp][] = [
  ["zh-CN", /^(?:zh-(?:cn|hans)|chs|简中|简体中文)$/i],
  ["zh-TW", /^(?:zh-(?:tw|hant)|cht|繁中|繁[体體]中文)$/i],
  ["en", /^(?:en(?:-us|-gb)?|eng|english|英语|英文)$/i],
  ["ja", /^(?:ja(?:-jp)?|jpn|japanese|日语|日文)$/i],
  ["ko", /^(?:ko(?:-kr)?|kor|korean|韩语|韩文)$/i],
  ["fr", /^(?:fr|fra|fre)$/i],
  ["de", /^(?:de|deu|ger)$/i],
  ["es", /^(?:es|spa)$/i],
  ["pt", /^(?:pt|por)$/i],
  ["it", /^(?:it|ita)$/i],
  ["ru", /^(?:ru|rus)$/i],
  ["th", /^(?:th|tha)$/i],
];

// Only explicit, unambiguous language markers. Never infer a language from
// a title, the file contents or the Host's locale.
export function subtitleLanguage(filename: string): SubtitleLanguage {
  const tokens = filename
    .replace(/\.vtt$/i, "")
    .replace(/zh_(cn|tw|hans|hant)/gi, "zh-$1")
    .split(/[._()[\]【】]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  let language: SubtitleLanguage = "und";
  for (const token of tokens.reverse()) {
    if (/^(?:sdh|forced|cc)$/i.test(token)) continue;
    const marker = markers.find(([, pattern]) => pattern.test(token));
    if (!marker) break;
    if (language !== "und" && marker[0] !== language) return "und";
    language = marker[0];
  }
  return language;
}

type Tracks = readonly { label: string }[];

function taken(label: string, tracks: Tracks) {
  return tracks.some(
    (track) => track.label.trim().toLowerCase() === label.trim().toLowerCase(),
  );
}

export function subtitleLabel(language: SubtitleLanguage, tracks: Tracks) {
  const base = language === "und" ? "字幕" : subtitleLanguages[language];
  let label = base;
  for (let i = 2; taken(label, tracks); i++) label = base + " " + i;
  return label;
}

export function labelError(label: string, tracks: Tracks) {
  if (!label.trim() || label.length > 80)
    return "请输入 1 至 80 个字符的显示名称";
  if (taken(label, tracks)) return "这部影片已有同名字幕，请换个名称";
  return "";
}

// The JSON envelope (including escapes and metadata), not just the raw file,
// must fit the smaller upload limit on this route.
const maxBytes = 1024 * 1024;
const tooLarge = "字幕连同显示名称和格式信息须在 1 MiB 以内，请精简后重试";
class SubtitleInputError extends Error {}

// Require a recognizable cue, not just a header or a timestamp inside a NOTE.
const stamp = /(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}/.source;
const cueTiming = new RegExp(
  "^" + stamp + "[ \\t]+-->[ \\t]+" + stamp + "(?:[ \\t]|$)",
);
function hasCue(content: string) {
  const [, ...blocks] = content.split(/\n{2,}/);
  return blocks.some((block) => {
    const [first, second] = block.split("\n", 2);
    if (!first || /^(?:NOTE(?:[ \t]|$)|STYLE$|REGION$)/.test(first))
      return false;
    return cueTiming.test(first.includes("-->") ? first : (second ?? ""));
  });
}

export async function readSubtitle(file: File) {
  if (!/\.vtt$/i.test(file.name))
    throw new SubtitleInputError("请选择 WebVTT（.vtt）字幕文件");
  if (file.size > maxBytes) throw new SubtitleInputError(tooLarge);
  const bytes = await file.arrayBuffer().catch(() => {
    throw new SubtitleInputError("无法读取字幕，请重新选择文件");
  });
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replace(/\r\n?/g, "\n");
  } catch {
    throw new SubtitleInputError("字幕编码有误，请另存为 UTF-8 后重试");
  }
  if (
    !/^WEBVTT(?:[ \t][^\n]*)?\n/.test(content) ||
    content.includes("\u0000") ||
    content.split("\n", 1)[0]!.includes("-->")
  )
    throw new SubtitleInputError("字幕格式有误，请检查 WEBVTT 文件头和内容");
  if (!hasCue(content))
    throw new SubtitleInputError("未找到有效的 WebVTT 字幕时间轴");
  return content;
}

export function subtitleBody(
  language: SubtitleLanguage,
  label: string,
  content: string,
) {
  const body = JSON.stringify({ language, label: label.trim(), content });
  if (new TextEncoder().encode(body).byteLength > maxBytes)
    throw new SubtitleInputError(tooLarge);
  return body;
}

function targetError(
  media: Pick<MediaItem, "id" | "displayName">,
  latest: MediaItem[],
  label: string,
) {
  const item = latest.find((entry) => entry.id === media.id);
  return item?.state === "published" && item.displayName === media.displayName
    ? labelError(label, item.subtitles)
    : "影片已变化或不再可用，请重新选择";
}

type Target = Pick<MediaItem, "id" | "displayName" | "subtitles">;

/** One file, one Host session, one confirmation. A lost POST may still have
 * queued a job, so a second click never replays it. */
export function createSubtitleDraft(media: Target, file: File) {
  const { account, adminCsrf } = useSession.getState();
  if (account?.role !== "host" || !adminCsrf) return null;
  const generation = currentSessionGeneration();
  const href = window.location.href;
  const controller = new AbortController();
  let released = false;
  let submitted = false;
  const current = () => {
    const session = useSession.getState();
    return (
      !released &&
      currentSessionGeneration() === generation &&
      window.location.href === href &&
      session.account?.role === "host" &&
      session.account.id === account.id &&
      session.adminCsrf === adminCsrf
    );
  };

  return {
    media,
    file,
    current,
    release() {
      released = true;
      controller.abort();
    },
    async submit(language: SubtitleLanguage, label: string) {
      if (submitted || !current()) return;
      submitted = true;
      let sent = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const content = await readSubtitle(file);
        if (!current()) return;
        const body = subtitleBody(language, label, content);
        const latest = await readWithDeadline<MediaItem[]>(
          "/api/v1/media",
          12_000,
          controller.signal,
        );
        if (!current()) return;
        const changed = targetError(media, latest, label);
        if (changed) return changed;

        sent = true;
        timeout = setTimeout(() => controller.abort(), 30_000);
        const job = await api<{ jobId: string }>(
          "/api/v1/admin/media/" + media.id + "/subtitles",
          {
            method: "POST",
            headers: { "x-csrf-token": adminCsrf },
            body,
            signal: controller.signal,
          },
        );
        if (!current()) return;
        if (!job?.jobId) throw new Error();
        return "字幕「" + label.trim() + "」已进入处理队列";
      } catch (cause) {
        if (!current()) return;
        if (cause instanceof SubtitleInputError) return cause.message;
        if (cause instanceof ApiError && cause.status < 500)
          return cause.status === 413
            ? "字幕请求过大，请精简到 1 MiB 以内"
            : cause.message;
        return sent
          ? "暂时无法确认字幕是否已入队，请先检查片库再决定是否重传"
          : "暂时无法核对影片，未上传字幕";
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
