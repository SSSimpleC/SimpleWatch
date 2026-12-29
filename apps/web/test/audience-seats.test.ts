import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AudienceSeats, SeatMixer } from "../src/pages/room/AudienceSeats.js";
import { initialVoiceState } from "../src/voice/types.js";
import { createDefaultAudioPreferences } from "../src/preferences.js";

const host = {
  id: "a",
  accountId: "account",
  nickname: "Host",
  role: "host",
  online: true,
} as const;
const guest = {
  id: "b",
  accountId: null,
  nickname: "访客",
  role: "member",
  online: true,
} as const;
const noop = () => undefined;
function render(overrides: Partial<Parameters<typeof AudienceSeats>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(AudienceSeats, {
      members: [host, guest],
      memberId: host.id,
      isHost: true,
      online: [],
      onAccountVolumeChange: noop,
      managingSeats: false,
      onManage: noop,
      onRemove: noop,
      immersive: false,
      voice: initialVoiceState,
      diagnostics: null,
      clockRttMs: null,
      liveRttMs: null,
      preferences: createDefaultAudioPreferences(),
      transientVolumes: { "member:b": 215 },
      onParticipantVolumeChange: noop,
      ...overrides,
    }),
  );
}
it("offers local mixing for peers only, on either side of the room", () => {
  const html = render();
  expect(html).toContain('aria-label="调节 访客 收听音量"');
  expect(html).toContain("收听音量 215%");
  expect(html).not.toContain("调节 Host");
  expect(html).toContain('aria-label="查看我的网络状态"');
  expect(html).not.toContain("seat-local-mute");
  expect(html).not.toContain('type="range"');
  expect(html.match(/data-network="unknown"/g)).toHaveLength(2);
  const peer = render({ memberId: guest.id, isHost: false });
  expect(peer).toContain('aria-label="调节 Host 收听音量"');
  expect(peer).not.toContain("管理同场成员");
});
it("marks a locally muted peer without claiming they closed their mic", () => {
  const html = render({ transientVolumes: { "member:b": 0 } });
  expect(html.match(/seat-local-mute/g)).toHaveLength(1);
  expect(html).toContain("我已将其静音");
  expect(html).toContain('aria-label="调节 访客 收听音量"');
});
it("shows personal network details without a self-volume control", () => {
  const html = renderToStaticMarkup(
    createElement(SeatMixer, {
      member: host,
      self: true,
      detail: "语音未连接 · 同步往返 12 ms",
      volume: 0,
      previous: undefined,
      onChange: noop,
      onDismiss: noop,
    }),
  );
  expect(html).toContain("语音未连接 · 同步往返 12 ms");
  expect(html).not.toContain('type="range"');
  expect(html).not.toContain("我已将其静音");
});
it("does not stack a mixer trigger under the host removal action", () => {
  const html = render({ managingSeats: true });
  expect(html).toContain('aria-label="移出 访客"');
  expect(html).not.toContain("seat-mix-trigger");
  expect(html).not.toContain("移出 Host");
});
it("keeps the immersive list collapsed with an accessible launcher", () => {
  const html = render({ immersive: true });
  expect(html).toContain('aria-label="展开同场观众"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("seat-mix-trigger");
});
it.each([0, 173, 500])(
  "shows the precise %i percent mix and matching actions",
  (volume) => {
    const html = renderToStaticMarkup(
      createElement(SeatMixer, {
        member: guest,
        detail: "语音网络良好 · 已开麦",
        volume,
        previous: 215,
        onChange: noop,
        onDismiss: noop,
      }),
    );
    expect(html).toContain('aria-label="访客 收听音量"');
    expect(html).toContain("语音网络良好 · 已开麦");
    expect(html).toContain('aria-label="精确设置访客 收听音量百分比"');
    expect(html).toContain('max="500"');
    expect(html).toContain(`value="${volume}"`);
    expect(html).toContain(volume === 0 ? "恢复 访客 声音" : "静音 访客");
    expect(html).toContain("重置 访客 收听音量为 100%");
    expect(html).toContain("此成员的音量仅保留在本次房间");
  },
);
it("displays all signed-in accounts once without granting extra seat controls", () => {
  const online = [
    host,
    ...["FJ233", "Lorrence", "Simple", "Conflict", "Fpliy"].map((nickname) => ({
      nickname,
      accountId: nickname,
    })),
  ];
  const args = { members: [host], online };
  const html = render(args);
  expect(html.match(/class="room-avatar"/g)).toHaveLength(6);
  expect(html).toContain("调节 Lorrence 收听音量");
  expect(html).not.toContain("room-online-count");
  expect(html).not.toContain("/ 5");
  expect(render({ ...args, managingSeats: true })).not.toContain(
    'class="room-remove"',
  );
});
