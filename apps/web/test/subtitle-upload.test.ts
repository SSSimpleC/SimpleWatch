import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSubtitleDraft,
  labelError,
  readSubtitle,
  subtitleBody,
  subtitleLabel,
  subtitleLanguage,
} from "../src/pages/admin/subtitle-upload.js";
import { invalidateSessionOperations } from "../src/session-generation.js";
import { useSession } from "../src/store.js";

const vtt = "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n";
const media = {
  id: "film",
  displayName: "电影.mp4",
  subtitles: [],
  state: "published",
};
const filename = "私人文件名".repeat(20) + ".vtt";

describe("subtitle metadata", () => {
  it.each([
    ["movie.zh-CN.vtt", "zh-CN"],
    ["movie.zh_Hant.vtt", "zh-TW"],
    ["movie.[简中].vtt", "zh-CN"],
    ["movie.en.SDH.VTT", "en"],
    ["movie.jpn.vtt", "ja"],
    ["movie.ja.en.vtt", "und"],
    ["movie.fr.vtt", "fr"],
    ["En route.vtt", "und"],
    ["Film.it.en.vtt", "und"],
    ["A Tale of Two Cities.vtt", "und"],
    ["电影.vtt", "und"],
    ["englishman.vtt", "und"],
    [filename, "und"],
  ])("only recognizes explicit markers in %s", (name, language) => {
    expect(subtitleLanguage(name)).toBe(language);
  });

  it("avoids ambiguous labels and keeps filename details private", () => {
    expect(subtitleLabel("und", [])).toBe("字幕");
    const tracks = [{ label: "英语" }, { label: " 英语 2 " }, { label: "SDH" }];
    expect(subtitleLabel("en", tracks)).toBe("英语 3");
    expect(labelError(" sdh ", tracks)).toContain("同名");
    expect(labelError(" ", tracks)).not.toBe("");
    expect(labelError("字".repeat(80), tracks)).toBe("");
    expect(labelError("字".repeat(81), tracks)).not.toBe("");
  });
});

describe("WebVTT preflight", () => {
  it("decodes BOM and line endings, allows cue IDs, notes and settings", async () => {
    const text =
      "WEBVTT header\n\nNOTE description\n\n1\n00:00:00.500 --> 00:00:02.200 align:start\n你好";
    await expect(
      readSubtitle(
        new File(["\uFEFF" + text.replaceAll("\n", "\r\n")], "a.VTT"),
      ),
    ).resolves.toBe(text);
  });

  it.each([
    [new File([vtt], "a.srt"), ".vtt"],
    [new File([new Uint8Array([255])], "a.vtt"), "UTF-8"],
    [new File([vtt + "\u0000"], "a.vtt"), "文件头"],
    [new File(["WEBVTT!!!\n" + vtt], "a.vtt"), "文件头"],
    [new File(["WEBVTT\n\nNOTE\n00:00.000 --> 00:01.000"], "a.vtt"), "时间轴"],
    [new File(["WEBVTT\n\nnot a cue"], "a.vtt"), "时间轴"],
    [new File([new Uint8Array(1048577)], "a.vtt"), "1 MiB"],
  ] as const)(
    "rejects invalid files before upload (%#)",
    async (file, message) => {
      await expect(readSubtitle(file)).rejects.toThrow(message);
    },
  );

  it("limits the UTF-8 wire body, including line escapes and multibyte labels", () => {
    const encoder = new TextEncoder();
    const initial = subtitleBody("en", "英语", vtt);
    const exact = vtt + "x".repeat(1048576 - encoder.encode(initial).length);
    expect(encoder.encode(subtitleBody("en", "英语", exact))).toHaveLength(
      1048576,
    );
    expect(() => subtitleBody("en", "英语", exact + "x")).toThrow("1 MiB");
    expect(() => subtitleBody("en", "英语", vtt + "\n".repeat(530000))).toThrow(
      "1 MiB",
    );
  });
});

function setup() {
  vi.stubGlobal("window", { location: { href: "/admin" } });
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  useSession
    .getState()
    .setAccount({ id: "host", username: "Host", role: "host" });
  useSession.getState().setAdminCsrf("csrf");
  const draft = createSubtitleDraft(media, new File([vtt], filename))!;
  return { draft, fetcher };
}

afterEach(() => {
  useSession.getState().clear();
  vi.unstubAllGlobals();
});

describe("one-shot subtitle confirmation", () => {
  it("posts the reviewed data once without a filename", async () => {
    const { draft, fetcher } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json([media]))
      .mockResolvedValueOnce(Response.json({ jobId: "job" }, { status: 202 }));
    const first = draft.submit("en", " 英语 ");
    await draft.submit("en", "英语");
    await expect(first).resolves.toContain("已进入处理队列");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe("/api/v1/admin/media/film/subtitles");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-csrf-token")).toBe("csrf");
    expect(init?.body).toBe(
      JSON.stringify({ language: "en", label: "英语", content: vtt }),
    );
  });

  it("cancels without a request and never submits as a replacement session", async () => {
    const { draft, fetcher } = setup();
    draft.release();
    await draft.submit("en", "英语");
    expect(fetcher).not.toHaveBeenCalled();
    const second = setup();
    second.fetcher.mockImplementationOnce(() => {
      invalidateSessionOperations();
      return Promise.resolve(Response.json([media]));
    });
    await second.draft.submit("en", "英语");
    expect(second.fetcher).toHaveBeenCalledTimes(1);
    expect(second.draft.current()).toBe(false);
  });

  it("rejects changed CSRF even before reading the file", async () => {
    const { draft, fetcher } = setup();
    useSession.getState().setAdminCsrf("another");
    await draft.submit("en", "英语");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [[], "影片已变化"],
    [[{ ...media, displayName: "renamed" }], "影片已变化"],
    [[{ ...media, state: "failed" }], "影片已变化"],
    [[{ ...media, subtitles: [{ label: "英语" }] }], "同名"],
  ] as const)(
    "rechecks the film and label before writing (%#)",
    async (latest, error) => {
      const { draft, fetcher } = setup();
      fetcher.mockResolvedValueOnce(Response.json(latest));
      await expect(draft.submit("en", "英语")).resolves.toContain(error);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("never replays a POST whose result is uncertain", async () => {
    const { draft, fetcher } = setup();
    fetcher
      .mockResolvedValueOnce(Response.json([media]))
      .mockRejectedValueOnce(new TypeError("lost"));
    await expect(draft.submit("en", "英语")).resolves.toContain("无法确认");
    await draft.submit("en", "英语");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
