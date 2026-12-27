import { ConnectionQuality } from "livekit-client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  SeatIndicators,
  seatStatus,
} from "../src/pages/room/SeatIndicators.js";
import { initialVoiceState } from "../src/voice/types.js";

const voice = {
  ...initialVoiceState,
  connection: "connected",
  localMicrophoneEnabled: true,
} as const;
const seat = {
  online: true,
  self: true,
  participant: undefined,
  voice,
  diagnostics: null,
  clockRttMs: null,
  liveRttMs: null,
};
const remote = {
  memberId: "other",
  accountId: null,
  nickname: "同伴",
  connected: true,
  subscribed: true,
  muted: false,
  microphoneEnabled: true,
  speaking: false,
  level: 0,
  connectionQuality: ConnectionQuality.Unknown,
};

it.each([
  [ConnectionQuality.Excellent, "good"],
  [ConnectionQuality.Good, "good"],
  [ConnectionQuality.Poor, "fair"],
  [ConnectionQuality.Lost, "poor"],
  [ConnectionQuality.Unknown, "unknown"],
] as const)(
  "uses remote quality %s without borrowing our RTT",
  (connectionQuality, network) => {
    const status = seatStatus({
      ...seat,
      self: false,
      clockRttMs: 980,
      participant: { ...remote, connectionQuality },
    });
    expect(status.network).toBe(network);
    expect(status.label).not.toContain("ms");
    expect(status.detail).not.toContain("ms");
    expect(status.mic).toBe(connectionQuality !== ConnectionQuality.Lost);
  },
);
it("includes the seat's server signal even for a silent viewer", () => {
  for (const [rtt, expected] of [
    [249, "good"],
    [250, "fair"],
    [400, "poor"],
  ] as const)
    expect(seatStatus({ ...seat, clockRttMs: rtt }).network).toBe(expected);
  expect(
    seatStatus({ ...seat, self: false, roomQuality: "fair" }).network,
  ).toBe("fair");
  expect(
    seatStatus({ ...seat, self: false, roomQuality: "good", online: false })
      .network,
  ).toBe("unknown");
  expect(
    seatStatus({
      ...seat,
      self: false,
      roomQuality: "poor",
      participant: {
        ...remote,
        connectionQuality: ConnectionQuality.Excellent,
      },
    }).network,
  ).toBe("poor");
});
it("separates voice quality from the local sync RTT", () => {
  expect(
    seatStatus({
      ...seat,
      voice: { ...voice, localConnectionQuality: ConnectionQuality.Lost },
      clockRttMs: 8,
    }).detail,
  ).toBe("语音连接中断 · 同步往返 8 ms");
  expect(seatStatus({ ...seat, self: false, clockRttMs: 12 }).detail).toBe(
    "语音网络未知",
  );
  expect(seatStatus({ ...seat, online: false }).detail).toBe("离线");
});

it("does not treat online as good or mask loss with a quick ping", () => {
  expect(seatStatus(seat).network).toBe("unknown");
  expect(seatStatus({ ...seat, clockRttMs: NaN, liveRttMs: -10 }).network).toBe(
    "unknown",
  );
  expect(seatStatus({ ...seat, clockRttMs: 16, liveRttMs: 251 })).toMatchObject(
    {
      network: "fair",
      label: "网络中等 · 直播往返 251 ms",
    },
  );
  expect(seatStatus({ ...seat, clockRttMs: 401 }).network).toBe("poor");
  expect(
    seatStatus({
      ...seat,
      clockRttMs: 8,
      voice: { ...voice, localConnectionQuality: ConnectionQuality.Lost },
    }).network,
  ).toBe("poor");
});

it("discards stale voice RTT, muted publications and reconnect leftovers", () => {
  const diagnostics = { roundTripTimeMs: 420, sampledAtMs: Date.now() };
  expect(seatStatus({ ...seat, diagnostics }).label).toBe(
    "网络较差 · 语音往返 420 ms",
  );
  expect(
    seatStatus({
      ...seat,
      diagnostics: { ...diagnostics, sampledAtMs: Date.now() - 6001 },
    }).network,
  ).toBe("unknown");
  const peer = {
    ...seat,
    self: false,
    participant: { ...remote, connectionQuality: ConnectionQuality.Good },
  };
  expect(
    seatStatus({ ...peer, participant: { ...peer.participant, muted: true } })
      .mic,
  ).toBe(false);
  const reconnect = { ...voice, connection: "reconnecting" } as const;
  expect(seatStatus({ ...peer, voice: reconnect })).toMatchObject({
    network: "unknown",
    mic: false,
  });
  expect(seatStatus({ ...seat, voice: reconnect })).toMatchObject({
    network: "poor",
    mic: false,
  });
  expect(seatStatus({ ...peer, online: false })).toMatchObject({
    network: "unknown",
    mic: false,
  });
});

it.each(["off", "requesting", "armed", "error", "transmitting"] as const)(
  "requires an unmuted publication and sending gate for %s",
  (microphone) => {
    const status = seatStatus({ ...seat, voice: { ...voice, microphone } });
    const html = renderToStaticMarkup(createElement(SeatIndicators, status));
    expect(html.includes("room-seat-mic")).toBe(microphone === "transmitting");
    expect(html).toContain('data-network="unknown"');
    expect(
      seatStatus({
        ...seat,
        voice: { ...voice, microphone, localMicrophoneEnabled: false },
      }).mic,
    ).toBe(false);
  },
);
