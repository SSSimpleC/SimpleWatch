import { expect, it } from "vitest";
import { filmMatcher, filmOption } from "../src/pages/room/film-search.js";

const titles = [
  "晚风 S01E08[1080p].mkv",
  "晚风 S01E09[1080p].mkv",
  "晚风 第二季 第08集",
  "晚风 EP008.mkv",
  "晚风 [08v2] [10bit].mp4",
  "晚风 S02E08.mkv",
];
const search = (query: string) =>
  titles.filter((title, i) => filmMatcher(query)(title, i));

it("does not confuse a season, resolution or queue position for the actual episode", () => {
  expect(search("01")).toEqual([]);
  expect(search("#02")).toEqual([titles[1]]);
  expect(search("＃１")).toEqual([titles[0]]);
  expect(filmMatcher("#2")("S01E02")).toBe(false);
  expect(filmMatcher("1")("高清.1080p.mp4")).toBe(false);
  expect(filmMatcher("8")("E1080p")).toBe(false);
  expect(filmMatcher("08")("08.mp4")).toBe(true);
});
it("finds episode markers including widths and unpadded searches without rewriting the actual title", () => {
  for (const term of ["第8集", "ＥＰ８", "08", "8", "第８話"]) {
    expect(search(term)).toEqual(titles.filter((_, i) => i !== 1));
  }
  expect(search("s1e8")).toEqual([titles[0]]);
  expect(search("第2季第8集")).toEqual([titles[5]]);
  expect(search("晚风")).toEqual(titles);
  expect(search("1080p")).toEqual(titles.slice(0, 2));
  expect(filmOption(titles[0]!)).toBe("S01E08 · " + titles[0]);
  expect(filmOption("E08 夏天")).toBe("E08 夏天");
  expect(filmOption("1984 [1080p]")).toBe("1984 [1080p]");
});
