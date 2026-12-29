import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InputReport, SystemInput } from "../src/components/InputProcessing.js";
import type { InputProcessing } from "../src/voice/types.js";

const unknown: InputProcessing = {
  echoCancellation: null,
  voiceIsolation: null,
  noiseSuppression: null,
  autoGainControl: null,
};

describe("input processing readouts", () => {
  it("offers system guidance without claiming a capture or an OS mode", () => {
    const idle = renderToStaticMarkup(
      createElement(SystemInput, { processing: undefined }),
    );
    expect(idle).toContain("网页无法切换或确认");
    expect(idle).toContain("语音突显");
    expect(idle).toContain("Voice Focus");
    expect(idle).toContain("Android");
    expect(idle).toContain("不会过滤单独共享的声音");
    expect(idle).not.toMatch(/当前采集|已开启|已关闭/);
    expect(
      renderToStaticMarkup(createElement(InputReport, { processing: null })),
    ).toBe("");
  });

  it("distinguishes unreported settings from a disabled feature", () => {
    const unavailable = renderToStaticMarkup(
      createElement(InputReport, { processing: unknown }),
    );
    expect(unavailable).toContain("浏览器未报告");
    expect(unavailable).not.toContain("已关闭");
    const saved = renderToStaticMarkup(
      createElement(InputReport, {
        sample: true,
        processing: {
          ...unknown,
          echoCancellation: "all",
          voiceIsolation: true,
          autoGainControl: false,
        },
      }),
    );
    expect(saved).toContain("本段试音");
    expect(saved).not.toContain("当前采集");
    expect(saved).toContain("全部播放声");
    expect(saved).toContain("已开启");
    expect(saved).toContain("已关闭");
    expect(saved).toContain("未报告");
  });
});
