import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  VoicePanel,
  type VoicePanelProps,
} from "../src/components/VoicePanel.js";
import {
  createDefaultAudioPreferences,
  withMicrophoneGain,
} from "../src/preferences.js";

const noop = () => undefined;
const baseline: VoicePanelProps = {
  preferences: createDefaultAudioPreferences(),
  selfName: "Host",
  connection: "connected",
  output: "awaiting-gesture",
  microphone: "off",
  inputDevices: [],
  outputDevices: [],
  sink: "default",
  onEntryChange: noop,
  onRetryOutput: noop,
  restoreBlocked: false,
  onPreferencesChange: noop,
  onEnableAudio: noop,
  onToggleMicrophone: noop,
  onRetry: noop,
  onPushToTalk: noop,
};

function render(overrides: Partial<VoicePanelProps> = {}) {
  return renderToStaticMarkup(
    createElement(VoicePanel, { ...baseline, ...overrides }),
  );
}

describe("voice mixer UI contract", () => {
  it("distinguishes disabled listening from microphone sending and remembers entry intent", () => {
    const html = render({
      microphone: "transmitting",
      sink: "unavailable",
      preferences: {
        ...baseline.preferences,
        microphoneOnEntry: true,
        outputDeviceId: "missing-headset",
      },
    });
    expect(html).toContain("麦克风仍在使用");
    expect(html).toContain("下次登录自动开麦");
    expect(html).toContain("重试收听");
    expect(html).toContain("改用系统默认");
    expect(html).not.toContain("通话已静音");
    expect(render({ microphone: "requesting" })).toContain("取消开麦");
    expect(
      render({
        restoreBlocked: true,
        preferences: {
          ...baseline.preferences,
          microphoneOnEntry: true,
          pushToTalk: true,
        },
      }),
    ).toContain("暂未恢复麦克风，请手动开启");
  });

  it("restores a visible selected microphone gain without requesting capture", () => {
    const preferences = withMicrophoneGain(
      { ...baseline.preferences, inputDeviceId: "fixture-one" },
      177,
    );
    expect(
      render({
        preferences,
        inputDevices: [{ deviceId: "fixture-one", label: "A" }],
      }),
    ).toContain("177%，增益区");
    expect(
      render({
        preferences,
        inputDevices: [{ deviceId: "fixture-two", label: "B" }],
      }),
    ).not.toContain("177%，增益区");
  });

  it("separates channel connection, blocked output and an uncaptured microphone", () => {
    const html = render();
    expect(html).toContain("已加入语音频道");
    expect(html).toContain("启用语音收听");
    expect(html).toContain("麦克风关闭 · 未采集");
    expect(html).not.toContain("采集声道尚未确认");
    expect(render({ microphone: "armed" })).toContain("麦克风采集声道尚未确认");
    expect(html).not.toContain("麦克风已接通");
  });

  it("keeps one personal mixer and puts individual gain in the seats instead", () => {
    const html = render();
    expect(html).not.toMatch(/type="range" min="0" max="500"/);
    expect(html).toMatch(/type="range" min="0" max="200"/);
    expect(html).not.toContain("voice-panel__others");
    expect(html).toContain("我的麦克风发送增益");
    expect(html).toContain('aria-label="降噪强度"');
    expect(html).toContain('aria-label="降噪：强力"');
    expect(html).not.toContain(">此成员的音量仅保留在本次房间");
    expect(html).not.toContain("本机收听 ·");
    expect(html).not.toContain("仅影响你的收听");
    expect(html).toContain("通话中不实时返听自己的麦克风");
  });

  it("uses the captured real device gain rather than a different default-device gain", () => {
    let preferences = withMicrophoneGain(createDefaultAudioPreferences(), 50);
    preferences = withMicrophoneGain(preferences, 170, "real-microphone");
    const html = render({
      preferences,
      effectiveInputDeviceId: "real-microphone",
    });
    expect(html).toContain("170%，增益区");
    expect(html).not.toContain("real-microphone");
  });

  it("disables gain for an unidentified default device without requesting capture", () => {
    const html = render();
    expect(html).not.toContain("实际麦克风尚未确认");
    expect(html).toContain('aria-description="识别到具体麦克风后可调节增益"');
    expect(html).toMatch(
      /disabled="" aria-label="我的麦克风发送增益"[^>]*value="100"/,
    );
    const identified = render({
      effectiveInputDeviceId: "physical-microphone",
    });
    expect(identified).not.toContain("实际麦克风尚未确认");
    expect(identified).not.toContain("识别到具体麦克风后可调节增益");
    expect(identified).not.toMatch(
      /disabled="" aria-label="我的麦克风发送增益"/,
    );
  });

  it("only exposes the reduction fader and exact entry when enabled", () => {
    const off = render();
    expect(off).toContain("有人发言时自动压低节目");
    expect(off).not.toContain("节目压低幅度");
    for (const duckPercent of [0, 50, 73, 100]) {
      const preferences = {
        ...createDefaultAudioPreferences(),
        autoDuck: true,
        duckPercent,
      };
      const on = render({ preferences });
      expect(on).toMatch(
        new RegExp(
          `type="range" min="0" max="100" step="1" aria-label="节目压低幅度"[^>]*value="${duckPercent}"`,
        ),
      );
      expect(on).toMatch(
        new RegExp(
          `aria-label="精确设置节目压低幅度百分比"[^>]*value="${duckPercent}"`,
        ),
      );
      expect(
        render({ preferences: { ...preferences, autoDuck: false } }),
      ).not.toContain("节目压低幅度");
    }
  });

  it("retains the privacy warning when a live microphone has zero gain", () => {
    const html = render({
      microphone: "transmitting",
      effectiveInputDeviceId: "physical-mic",
      preferences: withMicrophoneGain(baseline.preferences, 0, "physical-mic"),
    });
    expect(html).not.toContain("正在发送");
    expect(html).toContain("当前增益为 0%，麦克风仍在采集");
  });

  it.each([
    ["connecting", "发言连接中"],
    ["recovering", "发言恢复中"],
    ["interrupted", "输入中断"],
    ["unpublished", "发送中断"],
  ] as const)(
    "keeps capture releasable, but never claims to send during %s",
    (issue, summary) => {
      const html = render({
        microphone: "transmitting",
        microphoneIssue: issue,
        microphoneLevel: 0.7,
        output: "running",
        preferences: { ...baseline.preferences, pushToTalk: true },
      });
      expect(html).toContain(summary);
      expect(html).not.toContain("正在发送");
      if (issue === "connecting")
        expect(html).toContain("按住说话，松开停止发送");
      else expect(html).not.toContain("按住说话，松开停止发送");
      expect(html).toMatch(
        /<button class="dock-orb"[^>]*aria-label="关闭麦克风"[^>]*data-issue="true"/,
      );
      expect(html).not.toMatch(
        /<button class="dock-orb"[^>]*aria-label="关闭麦克风"[^>]*disabled/,
      );
    },
  );

  it("labels PTT armed capture honestly and does not call it off", () => {
    const html = render({
      preferences: { ...createDefaultAudioPreferences(), pushToTalk: true },
      microphone: "armed",
      output: "running",
    });
    expect(html).toContain("按键待命 · 麦克风仍在使用");
    expect(html).toContain("按住说话，松开停止发送");
    expect(html).toContain("关闭麦克风");
    expect(html).not.toContain("麦克风关闭 · 未采集");
  });

  it("shows media listening only when supported, and keeps it locked while armed or opening", () => {
    expect(render()).not.toContain("媒体收听");
    const media = { mediaListening: false, onMediaListening: () => true };
    expect(render(media)).toContain("媒体收听");
    for (const microphone of ["requesting", "armed", "transmitting"] as const) {
      expect(render({ ...media, microphone })).toMatch(
        /媒体收听 · 请先关麦<\/span><input type="checkbox" disabled/,
      );
    }
  });

  it("does not pretend browser controls are Apple's system microphone modes", () => {
    const html = render({
      preferences: { ...createDefaultAudioPreferences(), mode: "original" },
      microphone: "transmitting",
      channels: 1,
    });
    expect(html).toContain("原声（建议佩戴耳机）");
    expect(html).toContain("系统处理不一定关闭");
    expect(html).toContain("网页不能替你选择或确认这些模式");
    expect(html).toContain("麦克风采集：单声道");
    expect(html).not.toContain('<option value="voice-isolation"');
    expect(html).toContain("共享时人声降到 80 kbps");
    expect(html).toContain("共享声音独立传输，立体声最高 128 kbps");
  });

  it("keeps a distinct explicit cross-tab takeover action and a mobile dialog", () => {
    const html = render({ connection: "other-tab", onTakeover: noop });
    expect(html).toContain("语音由另一标签页使用");
    expect(html).toContain("在此标签页使用语音");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("<dialog");
    expect(html).toContain("收起语音设置");
  });

  it("separates a capture error and output overload from channel connectivity", () => {
    const html = render({
      microphoneError: "麦克风权限被拒绝",
      output: "running",
      outputOverloaded: true,
    });
    expect(html).toContain("麦克风权限被拒绝；收听与影片播放不受影响。");
    expect(html).toContain("混音声音过强");
    expect(html).toContain("已加入语音频道");
    expect(html).not.toContain("语音连接待重试");
  });

  it("offers a voluntary quiet break only on an already sending mic", () => {
    const props = {
      microphone: "transmitting",
      noiseState: "waiting",
      output: "running",
      onApplyNoise: noop,
    } as const;
    expect(render(props)).toContain("等待停顿");
    expect(render(props)).toContain("立即应用");
    expect(render({ ...props, microphone: "off" })).not.toContain("立即应用");
    expect(render({ ...props, microphoneIssue: "recovering" })).not.toContain(
      "立即应用",
    );
    expect(
      render({
        ...props,
        preferences: { ...baseline.preferences, pushToTalk: true },
      }),
    ).not.toContain("立即应用");
  });

  it("gives desktop and mobile controls unique ids and stable accessible slider names", () => {
    const html = render();
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const referenced = [
      ...html.matchAll(/(?:for|aria-labelledby)="([^"]+)"/g),
    ].map((match) => match[1]);
    for (const reference of referenced) expect(ids).toContain(reference);
    expect(html).toContain('aria-label="语音总音量"');
    expect(html).toContain('aria-label="我的麦克风发送增益"');
    expect(html.match(/>语音总音量<\/label>/g)).toHaveLength(1);
    for (const name of ["语音总音量", "我的麦克风发送增益"]) {
      const slider = html.indexOf(`aria-label="${name}"`);
      const readout = html.indexOf(`aria-label="精确设置${name}百分比"`);
      expect(slider).toBeGreaterThan(-1);
      expect(readout).toBeGreaterThan(slider);
    }
  });

  it("keeps voice-specific layout guards against the global room and settings rules", () => {
    const css = readFileSync(
      new URL("../src/components/voice-panel.css", import.meta.url),
      "utf8",
    );
    expect(css).toMatch(
      /\.screen-layout:has\(> \.audience-panel > \.voice-panel\)\s*\{\s*align-items: start;/,
    );
    expect(css).toMatch(
      /\.screen-layout > \.audience-panel:has\(> \.voice-panel\)\s*\{\s*min-width: 0;/,
    );
    expect(css).toMatch(
      /\.room-shell\.theater-mode \.audience-panel:has\(> \.voice-panel\)\s*\{\s*display: block;/,
    );
    expect(css).toMatch(
      /\.settings-panel\.voice-settings > \.voice-panel__check\s*\{\s*display: flex;/,
    );
    expect(css).toContain("body:has(.voice-panel__drawer[open])");
    expect(css).toContain("voice-option-scroll");
    expect(css).toContain("scrollbar-gutter: stable");
    expect(css).toMatch(/\.voice-panel\s*\{\s*position:\s*fixed/);
  });
});
