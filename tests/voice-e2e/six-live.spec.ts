import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { installStableMicrophones } from "./capture-fixture.js";
import { connections, expectChannelSize } from "./channel.js";
import {
  closeFixtureRoom,
  logoutFixtureSession,
  stopFixturePageActivity,
} from "./cleanup.js";
import { publishFixture, type PublishConfig } from "./relay-source.js";
import { expectVoiceJoined } from "./voice-ui.js";

const origin = "https://127.0.0.1:18443";
const names = ["Simple", "FJ233", "Conflict", "Fpliy", "Lorrence"];
const args = [
  "--disable-background-networking",
  "--no-proxy-server",
  "--mute-audio",
  "--enable-gpu",
  "--autoplay-policy=no-user-gesture-required",
  "--disable-features=MediaRouter",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
];

// OBS grants and SFU signaling are sensitive even in an isolated lab.
test.use({
  trace: "off",
  screenshot: "off",
  video: "off",
  launchOptions: { args },
});
test.skip(
  process.env.SIMPLEWATCH_RELAY_GATE !== "1",
  "Requires the isolated local MediaMTX relay",
);

async function restrictNetwork(context: BrowserContext) {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket(
    (url) => url.origin !== "wss://127.0.0.1:18443",
    (socket) => socket.close(),
  );
  // Browser HTTP routing doesn't cover ICE. The local SFU and relay need
  // neither external STUN/TURN nor any remote interface besides loopback.
  await context.addInitScript(() => {
    function check(candidate: string) {
      if (candidate && candidate.trim().split(/\s+/)[4] !== "127.0.0.1")
        throw new Error("Non-loopback RTC candidate");
    }
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) {
        super({ ...config, iceServers: [] });
      }
      override setConfiguration(config?: RTCConfiguration) {
        super.setConfiguration({ ...config, iceServers: [] });
      }
      override addIceCandidate(candidate?: RTCIceCandidateInit | null) {
        check(candidate?.candidate ?? "");
        return super.addIceCandidate(candidate);
      }
      override setRemoteDescription(description: RTCSessionDescriptionInit) {
        for (const line of description.sdp?.split(/\r?\n/) ?? [])
          if (line.startsWith("a=candidate:")) check(line);
        return super.setRemoteDescription(description);
      }
    };
  });
}

async function relayCount() {
  const response = await fetch(
    "http://127.0.0.1:19997/v3/webrtcsessions/list",
    {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    },
  );
  if (!response.ok) throw new Error("MediaMTX control HTTP " + response.status);
  const { itemCount } = (await response.json()) as { itemCount: number };
  return itemCount;
}

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

function frames(page: Page) {
  return page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>(
      'video[aria-label="直播画面"]',
    );
    if (
      !video ||
      video.paused ||
      video.videoWidth !== 960 ||
      !(video.srcObject instanceof MediaStream)
    )
      return 0;
    const live = video.srcObject
      .getTracks()
      .filter((track) => track.readyState === "live");
    if (
      live
        .map((track) => track.kind)
        .sort()
        .join(",") !== "audio,video"
    )
      return 0;
    const quality = video.getVideoPlaybackQuality();
    return quality.totalVideoFrames - quality.droppedVideoFrames;
  });
}

test("one independent WHIP publisher, five WHEP viewers and six uninterrupted voice seats", async ({
  browser,
}) => {
  expect(await relayCount()).toBe(0);
  const sender = await chromium.launch({
    headless: true,
    args: [
      ...args,
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ],
  });
  const contexts: BrowserContext[] = [];
  let roomId: string | undefined;
  const options = {
    baseURL: origin,
    ignoreHTTPSErrors: true,
    serviceWorkers: "block" as const,
  };
  const whep = new Map<string, number[]>();
  async function login(name: string) {
    const context = await browser.newContext(options);
    contexts.push(context);
    await restrictNetwork(context);
    await installStableMicrophones(context, true);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("response", (response) => {
      if (
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/whep")
      )
        whep.set(name, [...(whep.get(name) ?? []), response.status()]);
    });
    await page.goto("/");
    await page.getByLabel("账户名称").fill(name);
    await page
      .getByLabel("账户密码")
      .fill(
        name === "Host"
          ? "player-host-test-password-24-characters"
          : "player-viewer-test-password-24-characters",
      );
    await button(page, "进入放映室").click();
    await expectVoiceJoined(page);
    return page;
  }

  try {
    const host = await login("Host");
    const [created] = await Promise.all([
      host.waitForResponse(
        (r) =>
          r.url() === origin + "/api/v1/rooms" &&
          r.request().method() === "POST",
      ),
      button(host, "开启放映室").click(),
    ]);
    roomId = ((await created.json()) as { room: { id: string } }).room.id;
    await button(host, "进入主持房间").click();
    await expect(
      host.locator(".room-shell:not(.join-room-shell)"),
    ).toBeVisible();
    const viewers: Page[] = [];
    for (const name of names) {
      const page = await login(name);
      await expect(page).toHaveURL(host.url());
      await expect(
        page.locator(".room-shell:not(.join-room-shell)"),
      ).toBeVisible();
      viewers.push(page);
    }
    await expect(
      host.locator(".seat-list li[data-screening=true][data-voice=true]"),
    ).toHaveCount(6);
    await expectChannelSize(6);
    const seats = await connections();
    const speaker = viewers.at(-1)!;
    await button(speaker, "打开麦克风").click();
    const bridge = host.locator(
      'audio[data-simplewatch-voice="playout-bridge"]',
    );
    await expect(bridge).toHaveCount(1);
    const [config] = await Promise.all([
      host.waitForResponse(
        (r) =>
          r.url() ===
          origin + "/api/v1/rooms/" + roomId + "/live/publish-config",
      ),
      button(host, "切换直播").click(),
    ]);
    expect(config.status()).toBe(200);
    const source = await sender.newPage(options);
    await restrictNetwork(source.context());
    await source.route(origin + "/fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><body></body>",
      }),
    );
    await source.goto("/fixture");
    await publishFixture(source, (await config.json()) as PublishConfig);
    await Promise.all(viewers.map((page) => button(page, "观看直播").click()));
    await expect.poll(relayCount).toBe(6);
    const snapshot = () => Promise.all(viewers.map(frames));
    const videoEvidence = () =>
      source.evaluate(() =>
        (
          window as unknown as { readFixtureVideo(): Promise<unknown> }
        ).readFixtureVideo(),
      );
    try {
      await expect
        .poll(async () => Math.min(...(await snapshot())))
        .toBeGreaterThan(15);
    } catch (cause) {
      const evidence = await Promise.all(
        viewers.map((page) =>
          page.evaluate(() => {
            const v = document.querySelector<HTMLVideoElement>(
              'video[aria-label="直播画面"]',
            );
            return v
              ? {
                  w: v.videoWidth,
                  h: v.videoHeight,
                  ready: v.readyState,
                  paused: v.paused,
                  total: v.getVideoPlaybackQuality().totalVideoFrames,
                  dropped: v.getVideoPlaybackQuality().droppedVideoFrames,
                  tracks:
                    v.srcObject instanceof MediaStream
                      ? v.srcObject
                          .getTracks()
                          .map((t) => [t.kind, t.readyState, t.muted])
                      : [],
                }
              : null;
          }),
        ),
      );
      throw new Error(
        "Missing full-resolution fixture " +
          JSON.stringify({ source: await videoEvidence(), evidence }),
        { cause },
      );
    }
    const before = await snapshot();
    await expect
      .poll(async () =>
        Math.min(...(await snapshot()).map((n, i) => n - before[i]!)),
      )
      .toBeGreaterThan(65);
    // Do not judge throughput by startup packets. Wait for a full
    // compositor sample from each viewer, without a second RTC session.
    const monitor = host.locator(".audience-monitor");
    const measured = monitor.getByText("帧间隔 · 中位 / P99", { exact: true });
    await expect(measured).toHaveCount(5, { timeout: 26_000 });
    await host.setViewportSize({ width: 390, height: 844 });
    const disclosure = monitor.locator("details").first();
    await disclosure.locator("summary").click();
    await expect(disclosure.getByText(/双帧 \/ 长帧/)).toBeVisible();
    await expect
      .poll(() =>
        host.evaluate(() => {
          const row = document.querySelector(".audience-monitor details[open]");
          const tray = document.querySelector(".room-roster");
          if (!row || !tray) return false;
          return (
            row.getBoundingClientRect().bottom <=
            tray.getBoundingClientRect().top + 1
          );
        }),
      )
      .toBe(true);
    await host.setViewportSize({ width: 1360, height: 950 });
    const viewerRates = await Promise.all(
      viewers.map((p) =>
        p.evaluate(() => {
          const report = JSON.parse(
            sessionStorage.getItem("simplewatch.live-diagnostics") ?? "{}",
          ) as {
            renderedFramesPerSecond?: number;
            decodedFramesPerSecond?: number;
          };
          return [
            report.decodedFramesPerSecond,
            report.renderedFramesPerSecond,
          ];
        }),
      ),
    );
    console.info(
      "Local relay stats",
      JSON.stringify({ source: await videoEvidence(), viewerRates }),
    );
    expect(Object.fromEntries(whep)).toEqual(
      Object.fromEntries(names.map((name) => [name, [201]])),
    );
    await expect(bridge).toHaveCount(1);
    expect(await connections()).toEqual(seats);

    await button(host, "关闭房间").click();
    await host
      .getByRole("dialog", { name: "关闭放映室？" })
      .getByRole("button", { name: "关闭放映室", exact: true })
      .click();
    await expect(host).toHaveURL(origin + "/admin");
    roomId = undefined;
    await expect.poll(relayCount, { timeout: 12_000 }).toBe(0);
    await expect(
      host.locator(".channel-dock .channel-portraits button"),
    ).toHaveCount(5);
    await expect(
      host.locator(".channel-dock .channel-attendance"),
    ).toHaveAttribute("aria-label", "6 人在线");
    await expect(button(speaker, "关闭麦克风")).toBeVisible();
    await expect(bridge).toHaveCount(1);
    expect(await connections()).toEqual(seats);
  } finally {
    const failures: string[] = [];
    const cleanup = async (stage: string, action: () => Promise<void>) => {
      try {
        await action();
      } catch {
        failures.push(stage);
      }
    };
    await cleanup("publisher", () => sender.close());
    for (const context of contexts)
      await cleanup("stop page", () => stopFixturePageActivity([context]));
    const pending = roomId;
    if (pending)
      await cleanup("room", () =>
        closeFixtureRoom(contexts[0]!, pending, true),
      );
    for (const context of contexts.reverse()) {
      await cleanup("logout", () => logoutFixtureSession(context));
      await cleanup("context", () => context.close());
    }
    expect(failures).toEqual([]);
    await expectChannelSize(0);
  }
});
