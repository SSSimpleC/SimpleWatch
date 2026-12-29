import {
  devices,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type JSHandle,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RoomSnapshot } from "../../packages/contracts/src/index.js";

const origin = "https://127.0.0.1:18443";
const mediaId = "d8b0483b-b1d2-49d4-8f3b-f16341734bd4";
const hostPassword = "player-host-test-password-24-characters";
const viewerPassword = "player-viewer-test-password-24-characters";

interface PresentedFrame {
  mediaTime: number;
  presentedFrames: number;
  observedAtMs: number;
  expectedDisplayAtMs: number;
  paused: boolean;
}

interface MediaEventObservation {
  event: string;
  observedAtMs: number;
  mediaTime: number;
  playbackRate: number;
}

interface Evidence {
  snapshots: Array<{ receivedAtMs: number; snapshot: RoomSnapshot }>;
  clocks: Array<{ offsetMs: number; roundTripMs: number }>;
  mediaResponses: Array<{
    path: string;
    status: number;
    contentRange: string | undefined;
    mime: string | undefined;
  }>;
  pageErrors: string[];
}

test("real HTTPS content authorization preserves signed redirect, Range, HEAD and rejection", async ({
  page,
}) => {
  await login(page, "Host");
  const entry = await page.request.get(`/api/v1/media/${mediaId}/content`, {
    maxRedirects: 0,
  });
  expect(entry.status()).toBe(307);
  const signed = entry.headers().location;
  expect(signed).toMatch(/^\/media-files\/[^?]+\?e=\d+&s=/);
  if (!signed) throw new Error("Missing signed content redirect");
  const partial = await page.request.get(signed, {
    headers: { Range: "bytes=0-99" },
  });
  expect(partial.status()).toBe(206);
  expect(partial.headers()["content-range"]).toMatch(/^bytes 0-99\/\d+$/);
  expect(partial.headers()["content-type"]).toContain("video/mp4");
  expect((await partial.body()).length).toBe(100);
  expect(partial.headers()["accept-ranges"]).toBe("bytes");
  const etag = partial.headers().etag;
  expect(etag).toBeTruthy();
  expect(
    (
      await page.request.get(signed, {
        headers: { Range: "bytes=100-199", "If-Range": etag! },
      })
    ).status(),
  ).toBe(206);
  expect(
    (
      await page.request.get(signed, {
        headers: { Range: "bytes=100-199", "If-Range": '"different"' },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await page.request.get(signed, { headers: { Range: "bytes=999999999-" } })
    ).status(),
  ).toBe(416);
  expect(
    (
      await page.request.get(signed, { headers: { Range: "bytes=0-1,4-5" } })
    ).status(),
  ).toBe(416);

  const headEntry = await page.request.head(
    `/api/v1/media/${mediaId}/content`,
    { maxRedirects: 0 },
  );
  expect(headEntry.status()).toBe(307);
  const head = await page.request.head(headEntry.headers().location!);
  expect(head.status()).toBe(200);
  expect(Number(head.headers()["content-length"])).toBeGreaterThan(1_000_000);
  expect((await head.body()).length).toBe(0);
  const invalid = new URL(signed, origin);
  invalid.searchParams.set("s", "tampered");
  expect((await page.request.get(invalid.href)).status()).toBe(401);
  invalid.searchParams.set("e", "1");
  expect((await page.request.get(invalid.href)).status()).toBe(401);
  await page.context().clearCookies();
  expect((await page.request.get(signed)).status()).toBe(401);
});

test("Host seek, pause, rapid final target and page recovery reach actual presented frames", async ({
  browser,
}, testInfo) => {
  const host = await createClient(browser);
  const viewer = await createClient(browser);
  let roomId: string | undefined;
  try {
    await login(host.page, "Host");
    await closeExistingRoom(host.page);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page.getByRole("button", { name: "进入主持房间" }).click();
    await expect(host.page).toHaveURL(/\/room\//);
    roomId = new URL(host.page.url()).pathname.split("/").at(-1);
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    await expect(viewer.page).toHaveURL(/\/room\//);
    for (const page of [host.page, viewer.page]) {
      await expect(page.locator("video")).toHaveAttribute(
        "src",
        `/api/v1/media/${mediaId}/content`,
      );
      expect(
        await page
          .locator("video")
          .evaluate(
            (video) =>
              typeof (video as HTMLVideoElement).requestVideoFrameCallback,
          ),
      ).toBe("function");
    }

    await expect(
      viewer.page.getByRole("button", { name: "等待主持人", exact: true }),
    ).toBeDisabled();
    // Exercise the user's real Host control. No media src override, mocked route,
    // disabled autoplay policy, direct currentTime assignment or fake seek event.
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(0.2);
    await expect
      .poll(async () => await driftFromAuthority(viewer.page, viewer.evidence))
      .toBeLessThan(0.5);

    await seekWithKeyboard(host.page, 22);
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(21.5);
    await expect
      .poll(async () => await driftFromAuthority(viewer.page, viewer.evidence))
      .toBeLessThan(0.5);
    await seekWithKeyboard(host.page, 5);
    await expect
      .poll(async () => {
        const frame = await latestFrame(viewer.page);
        return Boolean(frame && frame.mediaTime >= 4.8 && frame.mediaTime < 10);
      })
      .toBe(true);

    await host.page
      .getByRole("button", { name: "Ⅱ 暂停", exact: true })
      .click();
    await expect
      .poll(() =>
        viewer.page
          .locator("video")
          .evaluate((video) => (video as HTMLVideoElement).paused),
      )
      .toBe(true);
    const beforePausedSeek = Date.now();
    await seekWithKeyboard(host.page, 16);
    await expect
      .poll(async () => {
        const frame = await latestFrame(viewer.page);
        // The controller pauses inside its own frame subscriber. Subscriber
        // ordering is not evidence of the final pause state; check the actual
        // element as well as the independent target-frame metadata.
        const paused = await viewer.page
          .locator("video")
          .evaluate((video) => (video as HTMLVideoElement).paused);
        return Boolean(
          frame &&
          frame.observedAtMs >= beforePausedSeek &&
          Math.abs(frame.mediaTime - 16) <= 0.15 &&
          paused,
        );
      })
      .toBe(true);

    for (const target of [35, 9, 42]) await seekWithPointer(host.page, target);
    await expect
      .poll(async () =>
        Math.abs(((await latestFrame(viewer.page))?.mediaTime ?? -100) - 42),
      )
      .toBeLessThan(0.3);
    await expect(viewer.page.locator("video")).toHaveJSProperty("paused", true);

    // Exercise a real document/connection recreation and focus recovery. This is
    // desktop automation evidence, not an assertion about actual iPad suspension.
    await viewer.page.reload();
    await expect(viewer.page.locator("video")).toHaveAttribute(
      "src",
      `/api/v1/media/${mediaId}/content`,
    );
    await expect(
      viewer.page.getByRole("button", { name: "等待主持人", exact: true }),
    ).toBeDisabled();
    await expect(
      viewer.page.getByRole("slider", { name: "播放进度" }),
    ).toHaveValue("42");
    await expect(viewer.page.locator("video")).toHaveJSProperty("paused", true);
    await expect(
      viewer.page.getByText("同步未完成，请重试", { exact: true }),
    ).not.toBeVisible();
    await viewer.page.screenshot({
      path: testInfo.outputPath("viewer-recovered-paused.png"),
    });
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    await expect(viewer.page.locator("video")).toHaveJSProperty("muted", false);
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(42.3);
    await expect
      .poll(async () => await driftFromAuthority(viewer.page, viewer.evidence))
      .toBeLessThan(0.5);

    for (const client of [host, viewer]) {
      expect(client.evidence.pageErrors).toEqual([]);
      expect(
        client.evidence.mediaResponses.some(
          (response) =>
            response.path.includes("/content") && response.status === 307,
        ),
      ).toBe(true);
      expect(
        client.evidence.mediaResponses.some(
          (response) =>
            response.path.startsWith("/media-files/") &&
            response.status === 206 &&
            response.contentRange,
        ),
      ).toBe(true);
    }
    await viewer.page.screenshot({
      path: testInfo.outputPath("viewer-final.png"),
    });
  } finally {
    await attachEvidence(testInfo, "host", host);
    await attachEvidence(testInfo, "viewer", viewer);
    if (roomId) await closeExistingRoom(host.page).catch(() => undefined);
    await host.context.close();
    await viewer.context.close();
  }
});

test("page-local comparisons preserve authenticated media and can return to normal sync", async ({
  browser,
}, testInfo) => {
  const host = await createClient(browser);
  const viewer = await createClient(browser);
  try {
    await login(host.page, "Host");
    await closeExistingRoom(host.page);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page.getByRole("button", { name: "进入主持房间" }).click();
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    await expect(viewer.page.locator("video")).toHaveAttribute(
      "src",
      `/api/v1/media/${mediaId}/content`,
    );
    await viewer.page.getByText("播放诊断", { exact: true }).click();
    const comparison = viewer.page.getByLabel("当前页面对照模式");
    await comparison.selectOption("native");
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "controls",
      true,
    );
    await expect(viewer.page.locator("video")).toHaveAttribute(
      "data-comparison-mode",
      "native",
    );
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "本机播放", exact: true })
      .click();
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(5);
    await seekWithKeyboard(host.page, 35);
    await expect
      .poll(async () => (await latestFrame(host.page))?.mediaTime ?? -1)
      .toBeGreaterThan(34.8);
    const nativePosition = (await latestFrame(viewer.page))?.mediaTime ?? -1;
    expect(nativePosition).toBeGreaterThan(0);
    expect(nativePosition).toBeLessThan(15);
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "playbackRate",
      1,
    );
    await expect(viewer.page.locator("video")).toHaveJSProperty("muted", false);
    expect(viewer.evidence.mediaResponses.some((r) => r.status === 307)).toBe(
      true,
    );
    expect(
      viewer.evidence.mediaResponses.some(
        (r) => r.status === 206 && r.mime?.includes("video/mp4"),
      ),
    ).toBe(true);
    await viewer.page.screenshot({
      path: testInfo.outputPath("native-comparison.png"),
    });

    await comparison.selectOption("host-only");
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "controls",
      false,
    );
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    await seekWithKeyboard(host.page, 10);
    await expect
      .poll(async () => {
        const t = (await latestFrame(viewer.page))?.mediaTime ?? -1;
        return t > 9.8 && t < 18;
      })
      .toBe(true);
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "playbackRate",
      1,
    );
    await expect(viewer.page.locator("video")).toHaveJSProperty("muted", false);
    await host.page
      .getByRole("button", { name: "Ⅱ 暂停", exact: true })
      .click();
    await expect(viewer.page.locator("video")).toHaveJSProperty("paused", true);
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "paused",
      false,
    );
    await viewer.page.screenshot({
      path: testInfo.outputPath("host-only-comparison.png"),
    });
    await viewer.page.reload();
    await expect(viewer.page.locator("video")).toHaveAttribute(
      "data-comparison-mode",
      "normal",
    );
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "controls",
      false,
    );
    expect(viewer.evidence.pageErrors).toEqual([]);
    expect(host.evidence.pageErrors).toEqual([]);
    await viewer.context.clearCookies();
    expect(
      (
        await viewer.page.request.get(`/api/v1/media/${mediaId}/content`, {
          maxRedirects: 0,
        })
      ).status(),
    ).toBe(401);
  } finally {
    await attachEvidence(testInfo, "comparison-host", host);
    await attachEvidence(testInfo, "comparison-viewer", viewer);
    await closeExistingRoom(host.page).catch(() => undefined);
    await host.context.close();
    await viewer.context.close();
  }
});

test("in-room reports and update notices preserve continuous playback and exact build identity", async ({
  browser,
}, testInfo) => {
  expect(
    testInfo.config.workers,
    "The generated identity fixture requires exclusive local-stack ownership",
  ).toBe(1);
  const host = await createClient(browser);
  const viewer = await createClient(browser);
  let browserVersionRequests = 0;
  const versionPath = resolve(
    process.env.PLAYER_GATE_WEB_ROOT ?? "dist/web",
    "player-version.json",
  );
  const originalVersion = await readFile(versionPath);
  let versionReplaced = false;
  viewer.page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/player-version.json")
      browserVersionRequests += 1;
  });
  try {
    await login(host.page, "Host");
    await closeExistingRoom(host.page);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page.getByRole("button", { name: "进入主持房间" }).click();
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    for (const page of [host.page, viewer.page]) {
      await expect(page.locator("video")).toHaveAttribute(
        "src",
        `/api/v1/media/${mediaId}/content`,
      );
    }
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    // A historical first frame is not evidence that presentation is still
    // advancing when we copy the report. Establish a fresh steady-state frame
    // after startup, while retaining the strict playing/continuity assertions.
    await expect
      .poll(async () => {
        const frame = await latestFrame(viewer.page);
        return Boolean(
          frame && frame.mediaTime > 3 && Date.now() - frame.observedAtMs < 250,
        );
      })
      .toBe(true);
    await expect(
      viewer.page.getByRole("status").filter({ hasText: /^正在播放/ }),
    ).toBeVisible();
    await expect
      .poll(async () => await driftFromAuthority(viewer.page, viewer.evidence))
      .toBeLessThanOrEqual(0.25);
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "seeking",
      false,
    );

    const versionResponse = await viewer.page.request.get(
      "/player-version.json",
    );
    expect(versionResponse.status()).toBe(200);
    expect(versionResponse.headers()["cache-control"]).toContain("no-store");
    const manifest = (await versionResponse.json()) as {
      schemaVersion: number;
      buildId: string;
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.buildId).toMatch(/^[a-f0-9]{64}$/);
    await expect.poll(() => browserVersionRequests).toBeGreaterThan(0);
    await expect(
      viewer.page.getByRole("status", { name: "播放器版本" }),
    ).toContainText(manifest.buildId.slice(0, 12));
    const roomUrl = viewer.page.url();
    const video = await viewer.page.locator("video").elementHandle();
    if (!video) throw new Error("Missing continuous playback video");
    const baseline = await video.evaluate((element) => ({
      atMs: performance.timeOrigin + performance.now(),
      currentTime: (element as HTMLVideoElement).currentTime,
    }));
    let documentNavigations = 0;
    viewer.page.on("framenavigated", (frame) => {
      if (frame === viewer.page.mainFrame()) documentNavigations += 1;
    });

    // Only the clipboard sink is substituted. The player, media requests,
    // clocks, currentTime, seek events and presented frames stay real.
    await viewer.page.evaluate(() => {
      const capture = window as unknown as { __copiedPlayerReport?: string };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (value: string) => {
            capture.__copiedPlayerReport = value;
            return Promise.resolve();
          },
        },
      });
    });
    await viewer.page.getByText("播放诊断", { exact: true }).click();
    const copy = viewer.page.getByRole("button", {
      name: "复制当前播放报告（不离开房间）",
      exact: true,
    });
    await copy.click();
    await expect(
      viewer.page.getByText("已复制脱敏播放报告（含最近事件），播放未中断。", {
        exact: true,
      }),
    ).toBeVisible();
    const copied = await viewer.page.evaluate(
      () =>
        (window as unknown as { __copiedPlayerReport?: string })
          .__copiedPlayerReport,
    );
    expect(copied).toBeTruthy();
    const report = JSON.parse(copied!) as {
      schemaVersion: number;
      buildId: string;
      latestBuildId: string | null;
      program: { playbackRate: number; currentTimeSec: number };
      controller: {
        phase: string;
        frameEvidence: string;
        intentId: number | null;
      };
      trace: unknown[];
    };
    expect(report.schemaVersion).toBe(1);
    expect(report.buildId).toBe(manifest.buildId);
    expect(report.latestBuildId).toBe(manifest.buildId);
    expect(report.program.playbackRate).toBe(1);
    expect(report.program.currentTimeSec).toBeGreaterThan(0);
    expect(report.controller).toMatchObject({
      phase: "playing",
      frameEvidence: "verified",
      intentId: null,
    });
    expect(report.trace.length).toBeGreaterThan(0);
    expect(report.trace.length).toBeLessThanOrEqual(120);
    expect(copied!.length).toBeLessThanOrEqual(64 * 1024);
    expect(copied).not.toContain(mediaId);
    expect(copied).not.toContain(roomUrl.split("/").at(-1));
    expect(copied).not.toMatch(
      /https?:\/\/|Bearer |__Host-sw_session|csrfToken/,
    );

    await viewer.page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () =>
            Promise.reject(
              new DOMException(
                "Local test clipboard denied",
                "NotAllowedError",
              ),
            ),
        },
      });
    });
    await copy.click();
    const fallback = viewer.page.getByRole("textbox", { name: "脱敏播放报告" });
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveJSProperty("readOnly", true);
    const fallbackReport = JSON.parse(await fallback.inputValue()) as {
      buildId: string;
      program: { currentTimeSec: number };
    };
    expect(fallbackReport.buildId).toBe(manifest.buildId);
    expect(fallbackReport.program.currentTimeSec).toBeGreaterThanOrEqual(
      report.program.currentTimeSec,
    );
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(baseline.currentTime + 1);
    await viewer.page.screenshot({
      path: testInfo.outputPath("in-room-report-fallback.png"),
      fullPage: true,
    });

    const nextBuild =
      manifest.buildId === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
    // The isolated local stack serves the actual generated identity file. Use
    // a real server-side update rather than page.route: WebKit service-worker
    // controlled pages can bypass that interception. Keep the worker enabled,
    // preserve every media request and restore the original bytes in finally.
    versionReplaced = true;
    await writeFile(
      versionPath,
      JSON.stringify({ schemaVersion: 1, buildId: nextBuild }),
    );
    // Respect the real 15-second version-check throttle. This does not replace
    // timers or alter the player clock; pageshow only asks for a fresh identity.
    await viewer.page.waitForTimeout(16_000);
    await viewer.page.evaluate(() =>
      window.dispatchEvent(new Event("pageshow")),
    );
    await expect(
      viewer.page.getByRole("status", { name: "播放器版本" }),
    ).toContainText(`已有新版 ${nextBuild.slice(0, 12)}`);
    await expect(
      viewer.page.getByRole("button", {
        name: "刷新更新播放器",
        exact: true,
      }),
    ).toBeVisible();
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(baseline.currentTime + 16);
    expect(viewer.page.url()).toBe(roomUrl);
    expect(documentNavigations).toBe(0);
    expect(
      await video.evaluate(
        (element) =>
          element.isConnected && element === document.querySelector("video"),
      ),
    ).toBe(true);
    const final = await video.evaluate((element) => ({
      atMs: performance.timeOrigin + performance.now(),
      currentTime: (element as HTMLVideoElement).currentTime,
      paused: (element as HTMLVideoElement).paused,
      playbackRate: (element as HTMLVideoElement).playbackRate,
    }));
    const disruptiveEvents = await viewer.page.evaluate(
      (sinceMs) =>
        (
          (
            window as unknown as {
              __playerGateMediaEvents?: MediaEventObservation[];
            }
          ).__playerGateMediaEvents ?? []
        ).filter(
          (event) =>
            event.observedAtMs >= sinceMs &&
            ["seeking", "pause", "ratechange"].includes(event.event),
        ),
      baseline.atMs,
    );
    // Preserve the measurements before asserting: an actual restart or seek
    // must retain its evidence, not just a later frame after it has recovered.
    await testInfo.attach("in-room-report", {
      body: copied!,
      contentType: "application/json",
    });
    await testInfo.attach("report-update-continuity", {
      body: JSON.stringify(
        {
          manifest,
          nextBuild,
          baseline,
          final,
          documentNavigations,
          disruptiveEvents,
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
    expect(final.paused).toBe(false);
    expect(final.playbackRate).toBe(1);
    expect(
      Math.abs(
        final.currentTime -
          baseline.currentTime -
          (final.atMs - baseline.atMs) / 1000,
      ),
    ).toBeLessThan(0.5);
    expect(disruptiveEvents).toEqual([]);
    expect(viewer.evidence.pageErrors).toEqual([]);
    await viewer.page.screenshot({
      path: testInfo.outputPath("in-room-update-notice.png"),
      fullPage: true,
    });
  } finally {
    if (versionReplaced) await writeFile(versionPath, originalVersion);
    await attachEvidence(testInfo, "report-host", host);
    await attachEvidence(testInfo, "report-viewer", viewer);
    await closeExistingRoom(host.page).catch(() => undefined);
    await host.context.close();
    await viewer.context.close();
  }
});

test("mobile WebKit keeps a continuous 35-second playback window stable", async ({
  browser,
  browserName,
}, testInfo) => {
  // Device emulation exercises the real touch/mobile page path, not iOS's
  // AVFoundation pipeline. The deterministic controller gate and real-device
  // acceptance remain separate requirements.
  test.skip(
    browserName !== "webkit",
    "This gate explicitly exercises mobile WebKit",
  );
  const host = await createClient(browser);
  const viewer = await createClient(browser, { ...devices["iPhone 13"] });
  try {
    await login(host.page, "Host");
    await closeExistingRoom(host.page);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page.getByRole("button", { name: "进入主持房间" }).click();
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    for (const page of [host.page, viewer.page]) {
      await expect(page.locator("video")).toHaveAttribute(
        "src",
        `/api/v1/media/${mediaId}/content`,
      );
    }
    await seekWithKeyboard(host.page, 5);
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    // Exclude initial decoding and the explicit test seek. Once this window
    // starts, no command, media assignment or recovery action is injected.
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? -1)
      .toBeGreaterThan(6);
    await expect(viewer.page.locator("video")).toHaveJSProperty(
      "seeking",
      false,
    );
    const authoritative = viewer.evidence.snapshots.at(-1)?.snapshot;
    expect(authoritative?.transport?.state).toBe("playing");
    if (!authoritative?.transport) throw new Error("Missing playing authority");
    await expect.poll(() => viewer.evidence.clocks.length).toBeGreaterThan(0);
    const clockSamples = viewer.evidence.clocks
      .filter(
        (sample) => Number.isFinite(sample.offsetMs) && sample.roundTripMs >= 0,
      )
      .sort((left, right) => left.roundTripMs - right.roundTripMs)
      .slice(0, 3);
    const offsetMs = quantile(
      clockSamples.map((sample) => sample.offsetMs),
      0.5,
    );
    expect(Number.isFinite(offsetMs)).toBe(true);

    const observation = await viewer.page.evaluate(async () => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing video in mobile steady-state gate");
      // Use the same origin for frames, events and samples. WebKit can
      // rebase timeOrigin on a wall-clock correction during this window.
      const originMs = (window as unknown as { __playerGateOrigin: number })
        .__playerGateOrigin;
      const beganMonotonicMs = performance.now();
      const beganAtMs = originMs + beganMonotonicMs;
      const deadlineMs = beganMonotonicMs + 35_000;
      const samples: Array<{
        observedAtMs: number;
        currentTime: number;
        playbackRate: number;
        paused: boolean;
        seeking: boolean;
        readyState: number;
        bufferedAheadSec: number;
        visibility: string;
      }> = [];
      const sample = () => {
        let bufferedAheadSec = 0;
        for (let i = 0; i < video.buffered.length; i += 1) {
          if (
            video.buffered.start(i) <= video.currentTime &&
            video.buffered.end(i) >= video.currentTime
          )
            bufferedAheadSec = video.buffered.end(i) - video.currentTime;
        }
        samples.push({
          observedAtMs: originMs + performance.now(),
          currentTime: video.currentTime,
          playbackRate: video.playbackRate,
          paused: video.paused,
          seeking: video.seeking,
          readyState: video.readyState,
          bufferedAheadSec,
          visibility: document.visibilityState,
        });
      };
      sample();
      await new Promise<void>((resolve) => {
        const interval = window.setInterval(sample, 250);
        const finish = () => {
          const remainingMs = deadlineMs - performance.now();
          if (remainingMs > 0) {
            // Timers can fire just before their nominal delay after coarse
            // clock quantization. Extend the measurement; never reduce the
            // required 35-second observation or its playback assertions.
            window.setTimeout(finish, Math.ceil(remainingMs) + 1);
            return;
          }
          window.clearInterval(interval);
          sample();
          resolve();
        };
        window.setTimeout(
          finish,
          Math.ceil(deadlineMs - performance.now()) + 1,
        );
      });
      const endedAtMs = originMs + performance.now();
      const observed = window as unknown as {
        __playerGateFrames?: PresentedFrame[];
        __playerGateMediaEvents?: MediaEventObservation[];
      };
      return {
        beganAtMs,
        endedAtMs,
        samples,
        frames: (observed.__playerGateFrames ?? []).filter(
          (frame) =>
            frame.observedAtMs >= beganAtMs && frame.observedAtMs <= endedAtMs,
        ),
        events: (observed.__playerGateMediaEvents ?? []).filter(
          (event) =>
            event.observedAtMs >= beganAtMs && event.observedAtMs <= endedAtMs,
        ),
      };
    });
    const transport = authoritative.transport;
    const frameDriftSec = observation.frames.map((frame) => {
      const target =
        transport.positionSec +
        ((frame.expectedDisplayAtMs + offsetMs - transport.anchoredAtServerMs) /
          1000) *
          transport.rate;
      return target - frame.mediaTime;
    });
    const absoluteDrift = frameDriftSec.map(Math.abs);
    const frameTimes = [
      observation.beganAtMs,
      ...observation.frames.map((frame) => frame.observedAtMs),
      observation.endedAtMs,
    ];
    const frameGapsMs = frameTimes
      .slice(1)
      .map((time, index) => time - frameTimes[index]!);
    const eventCounts = Object.fromEntries(
      ["seeking", "seeked", "waiting", "stalled", "ratechange", "pause"].map(
        (event) => [
          event,
          observation.events.filter((entry) => entry.event === event).length,
        ],
      ),
    );
    const summary = {
      durationMs: observation.endedAtMs - observation.beganAtMs,
      frameCount: observation.frames.length,
      driftP95Sec: quantile(absoluteDrift, 0.95),
      driftMaxSec: Math.max(...absoluteDrift),
      maximumFrameGapMs: Math.max(...frameGapsMs),
      frameGapsOver125Ms: frameGapsMs.filter((gap) => gap > 125).length,
      eventCounts,
      clockSamples,
      offsetMs,
    };
    // Attach the whole window before any assertion, so a failed distribution or
    // stall assertion cannot hide the measurements behind a later good frame.
    await testInfo.attach("mobile-continuous-window", {
      body: JSON.stringify(
        {
          summary,
          authority: authoritative,
          ...observation,
          frameDriftSec,
          frameGapsMs,
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
    expect(summary.durationMs).toBeGreaterThanOrEqual(35_000);
    expect(observation.samples.length).toBeGreaterThanOrEqual(120);
    expect(summary.frameCount).toBeGreaterThan(850);
    expect(summary.driftP95Sec).toBeLessThan(0.5);
    expect(summary.driftMaxSec).toBeLessThan(0.75);
    expect(summary.maximumFrameGapMs).toBeLessThan(250);
    expect(summary.frameGapsOver125Ms).toBeLessThanOrEqual(1);
    expect(eventCounts.seeking).toBe(0);
    expect(eventCounts.waiting).toBe(0);
    expect(eventCounts.stalled).toBe(0);
    expect(eventCounts.pause).toBe(0);
    expect(eventCounts.ratechange).toBe(0);
    expect(
      observation.samples.every((sample) => sample.playbackRate === 1),
    ).toBe(true);
    expect(
      observation.samples.every(
        (sample) =>
          !sample.paused && !sample.seeking && sample.visibility === "visible",
      ),
    ).toBe(true);
    expect(viewer.evidence.snapshots.at(-1)?.snapshot.revision).toBe(
      authoritative.revision,
    );
    expect(viewer.evidence.pageErrors).toEqual([]);
    expect(host.evidence.pageErrors).toEqual([]);
    await viewer.page.screenshot({
      path: testInfo.outputPath("mobile-continuous-final.png"),
    });
  } finally {
    await attachEvidence(testInfo, "steady-host", host);
    await attachEvidence(testInfo, "steady-mobile-viewer", viewer);
    await closeExistingRoom(host.page).catch(() => undefined);
    await host.context.close();
    await viewer.context.close();
  }
});

test("host source switch, OBS setup and empty live exit work without affecting viewers", async ({
  browser,
}) => {
  const host = await createClient(browser, {
    serviceWorkers: "block",
    viewport: { width: 390, height: 844 },
  });
  const viewer = await createClient(browser, { serviceWorkers: "block" });
  const h = host.page;
  const v = viewer.page;
  const press = (name: string) =>
    h.getByRole("button", { name, exact: true }).click();
  try {
    await login(h, "Host");
    await closeExistingRoom(h);
    await press("开启放映室");
    await press("进入主持房间");
    await login(v, "Simple");
    for (const page of [h, v]) {
      await expect(page.getByText("同步在线", { exact: true })).toBeVisible();
      await page.route("**/api/v1/rooms/*/live/status", (route) =>
        route.fulfill({
          json: {
            state: "offline",
            hasVideo: false,
            hasAudio: false,
            videoTrackCount: 0,
            audioTrackCount: 0,
            sourceHealth: "unknown",
            sourceBitrateMbps: null,
            sourcePacketLossPercent: null,
            checkedAt: new Date().toISOString(),
          },
        }),
      );
    }
    const bar = h.getByRole("group", { name: "节目来源" });
    await expect(v.getByRole("group", { name: "节目来源" })).toHaveCount(0);
    await expect(bar).toBeVisible();
    await press("切换直播");
    await expect(v.getByText("等待直播信号", { exact: true })).toBeVisible();
    await expect(
      v.getByRole("button", { name: /设置 OBS|OBS 推流助手/ }),
    ).toHaveCount(0);
    await press("设置 OBS");
    const dialog = h.getByRole("dialog", { name: "OBS 推流助手" });
    await dialog.getByLabel("硬件编码器").selectOption("apple");
    await dialog.getByRole("button", { name: /高运动/ }).click();
    const rate = dialog.getByLabel("视频码率", { exact: true });
    await rate.fill("5077");
    await expect(dialog.getByRole("alert")).toContainText("50 的整数倍");
    await rate.fill("5100");
    const download = h.waitForEvent("download");
    await press("下载配置包");
    const zip = await download;
    expect(zip.suggestedFilename()).toMatch(
      /^SimpleWatch-AppleVT-900p60-5100-[0-9A-F]{6}\.zip$/,
    );
    const payload = await readFile(await zip.path());
    expect(payload.subarray(0, 4).toString("hex")).toBe("504b0304");
    expect(payload.includes(Buffer.from("basic.ini"))).toBe(true);
    expect(payload.includes(Buffer.from(origin))).toBe(false);
    await dialog.locator(".relay-guide summary").first().click();
    const scenes = dialog.getByRole("button", { name: "下载 Mac 场景集合" });
    await expect(scenes).toBeVisible();
    const sceneEvent = h.waitForEvent("download");
    await scenes.click();
    const scene = await sceneEvent;
    expect(scene.suggestedFilename()).toBe("SimpleWatch-OBS-macOS.json");
    expect(await readFile(await scene.path(), "utf8")).not.toContain(
      "bearer_token",
    );
    await dialog.getByRole("button", { name: "Windows", exact: true }).click();
    await expect(dialog.getByText(/应用程序音频采集/)).toBeVisible();
    await dialog.getByRole("button", { name: "Linux", exact: true }).click();
    await expect(dialog.getByText(/勾选「本地文件」/)).toBeVisible();
    await press("逐项设置");
    await press("5 编码器");
    await expect(dialog.getByText("5100 Kbps", { exact: true })).toBeVisible();
    await press("下一步");
    await expect(dialog.getByText("192 Kbps", { exact: true })).toBeVisible();
    await press("检查现有配置");
    await dialog.locator("input[type=file]").setInputFiles([
      {
        name: "basic.ini",
        mimeType: "text/plain",
        buffer: Buffer.from("[Output]\nMode=Simple\n"),
      },
      {
        name: "streamEncoder.json",
        mimeType: "application/json",
        buffer: Buffer.from('{"bitrate":"private-marker"}'),
      },
    ]);
    await expect(dialog.getByRole("status")).toContainText("项待核对");
    await expect(dialog).not.toContainText("private-marker");
    await press("设置 → 输出 → 直播");
    await expect(dialog.getByText("高级", { exact: true })).toBeVisible();
    await h.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await press("OBS 推流助手");
    await expect(rate).toHaveValue("5100");
    await press("关闭推流助手");
    await expect(bar).toBeInViewport();
    await press("选片");
    await press("退出直播，回到待机");
    for (const page of [h, v])
      await expect(page.locator(".room-shell")).toHaveAttribute(
        "data-screen-mode",
        "idle",
      );
    await press("选片");
    await h.getByLabel("搜索片库").fill("fixture");
    await h.getByRole("button", { name: "sync-player-fixture.mp4" }).click();
    for (const page of [h, v])
      await expect(page.locator("video")).toHaveAttribute(
        "data-media-id",
        mediaId,
      );
    await expect(h.getByLabel("选片面板")).toHaveCount(0);
    for (const client of [host, viewer])
      expect(client.evidence.pageErrors).toEqual([]);
  } finally {
    await closeExistingRoom(h).catch(() => undefined);
    await Promise.all([host.context.close(), viewer.context.close()]);
  }
});

test("blocked tab storage, interrupted live status and recovery keep each user in the same room", async ({
  browser,
}) => {
  const host = await createClient(browser, { serviceWorkers: "block" });
  const viewer = await createClient(browser, { serviceWorkers: "block" });
  try {
    await host.page.addInitScript(() => {
      const saveLocal = localStorage.setItem.bind(localStorage);
      Storage.prototype.setItem = function (key: string, value: string) {
        if (this === sessionStorage) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        saveLocal(key, value);
      };
    });
    await viewer.page.addInitScript(() => {
      Object.defineProperty(window, "sessionStorage", {
        get() {
          throw new DOMException("Private", "SecurityError");
        },
      });
    });
    await login(host.page, "Host");
    await closeExistingRoom(host.page);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page.getByRole("button", { name: "进入主持房间" }).click();
    await login(viewer.page, "Simple");
    const clients = [host, viewer];
    for (const client of clients)
      await expect(
        client.page.getByText("同步在线", { exact: true }),
      ).toBeVisible();
    const activeUrl = host.page.url();
    await expect(viewer.page).toHaveURL(activeUrl);
    await expect(viewer.page.locator(".room-header a.room-brand")).toHaveCount(
      0,
    );
    await host.page.getByLabel("选择点播影片").selectOption(mediaId);
    for (const client of clients) {
      await expect(client.page.locator("video")).toHaveAttribute(
        "data-media-id",
        mediaId,
      );
    }
    await expect(
      viewer.page.getByRole("button", { name: "等待主持人", exact: true }),
    ).toBeDisabled();
    await expect(
      viewer.page.getByRole("button", { name: /▶ 播放|Ⅱ 暂停|−10s|\\+10s/ }),
    ).toHaveCount(0);
    await expect(
      viewer.page.getByRole("slider", { name: "播放进度" }),
    ).toBeDisabled();
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    for (const client of clients)
      await expect
        .poll(async () => (await latestFrame(client.page))?.mediaTime ?? 0)
        .toBeGreaterThan(0.4);

    const beforeBrowse = viewer.evidence.snapshots.at(-1)?.snapshot.revision;
    const hostFilm = host.page.locator("video");
    const beforeTime = await hostFilm.evaluate((el) => {
      el.dataset.browseProbe = "stable";
      return (el as HTMLVideoElement).currentTime;
    });
    await host.page.getByRole("button", { name: "选片", exact: true }).click();
    await expect(
      host.page.getByText("点播仍在继续", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        hostFilm.evaluate((el) => (el as HTMLVideoElement).currentTime),
      )
      .toBeGreaterThan(beforeTime + 1);
    await host.page.keyboard.press("Escape");
    await expect(hostFilm).toBeVisible();
    await expect(hostFilm).toHaveAttribute("data-browse-probe", "stable");
    await expect
      .poll(async () => (await latestFrame(viewer.page))?.mediaTime ?? 0)
      .toBeGreaterThan(beforeTime + 1);
    expect(viewer.evidence.snapshots.at(-1)?.snapshot.revision).toBe(
      beforeBrowse,
    );

    // Only the status read is simulated. No publisher or TURN infrastructure
    // is created, and the viewer must never attempt a real WHEP subscription.
    let status: "online" | "lost" | "offline" = "online";
    let receivingCheckFailed = true;
    await host.page.route("**/api/v1/rooms/*/live/status", (r) => {
      if (status === "lost") return r.fulfill({ status: 503, json: {} });
      const on = status === "online";
      return r.fulfill({
        json: {
          state: status,
          hasVideo: on,
          hasAudio: on,
          videoTrackCount: Number(on),
          audioTrackCount: Number(on),
          sourceHealth: on ? "good" : "unknown",
          sourceBitrateMbps: on ? 5.75 : null,
          sourcePacketLossPercent: on ? 0 : null,
          checkedAt: new Date().toISOString(),
        },
      });
    });
    await viewer.page.route("**/api/v1/rooms/*/live/status", (r) =>
      receivingCheckFailed
        ? r.fulfill({ status: 503, json: {} })
        : r.fulfill({
            json: {
              state: "offline",
              hasVideo: false,
              hasAudio: false,
              videoTrackCount: 0,
              audioTrackCount: 0,
              sourceHealth: "unknown",
              sourceBitrateMbps: null,
              sourcePacketLossPercent: null,
              checkedAt: new Date().toISOString(),
            },
          }),
    );
    await host.page.getByRole("button", { name: "切换直播" }).click();
    const uplink = host.page.locator(".director-readings");
    await expect(uplink).toContainText("5.75");
    await expect(viewer.page.getByText(/暂时无法确认直播信号/)).toBeVisible();
    const stream = viewer.page.locator("video");
    await stream.evaluate((el) =>
      el.setAttribute("data-viewer-probe", "stable"),
    );
    const current = viewer.evidence.snapshots.at(-1)?.snapshot;
    await host.page.getByRole("button", { name: "选片", exact: true }).click();
    await expect(host.page.getByText("直播仍在继续")).toBeVisible();
    await expect(
      host.page.locator(".film-results button", {
        hasText: "sync-player-fixture.mp4",
      }),
    ).toHaveCount(0);
    await host.page.getByRole("button", { name: /返回服务器影片/ }).click();
    await host.page.getByRole("button", { name: "取消", exact: true }).click();
    await host.page
      .getByRole("button", { name: "直播控制", exact: true })
      .click();
    await expect(uplink).toBeVisible();
    await expect(stream).toHaveAttribute("data-viewer-probe", "stable");
    expect(viewer.evidence.snapshots.at(-1)?.snapshot.revision).toBe(
      current?.revision,
    );
    status = "lost";
    await expect(
      host.page.getByText("无法确认直播信号", { exact: true }),
    ).toBeVisible();
    await expect(uplink).toHaveCount(0);
    await expect(host.page.getByText("正在直播", { exact: true })).toHaveCount(
      0,
    );
    status = "offline";
    receivingCheckFailed = false;
    await expect(
      host.page.getByText("等待直播信号", { exact: true }),
    ).toBeVisible();
    await expect(
      viewer.page.getByText("等待直播信号", { exact: true }),
    ).toBeVisible();
    await expect(stream).toHaveAttribute("data-viewer-probe", "stable");
    await host.page.getByRole("button", { name: "返回服务器影片" }).click();
    for (const client of clients) {
      await expect(client.page.locator("video")).toHaveAttribute(
        "data-media-id",
        mediaId,
      );
      await expect(client.page).toHaveURL(activeUrl);
      expect(client.evidence.pageErrors).toEqual([]);
    }
  } finally {
    await closeExistingRoom(host.page).catch(() => undefined);
    await host.context.close();
    await viewer.context.close();
  }
});

test("ready episodes keep their resume action while a slower program refresh and incomplete OBS status arrive", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Single isolated control-channel fixture",
  );
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 320, height: 760 });
  let ready = false;
  let pending = false;
  let resume!: () => void;
  const delayed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const title =
    "夏日特别放映 · The long path home across the mountains and the sea S01E08 [1080p].mp4";
  const queue = "019f6555-77a3-753c-bbfd-7c27c1d70f50";
  const episode = "019f6555-77a3-753c-bbfd-7c27c1d70f51";
  let notify: (() => void) | undefined;
  try {
    // Install the websocket proxy before loading the SPA document, not
    // between in-document transitions from the studio and screening room.
    await page.routeWebSocket(/\/api\/v1\/rooms\/[^/]+\/ws$/, (socket) => {
      socket.connectToServer();
      notify = () =>
        socket.send(
          JSON.stringify({
            type: "library.changed",
            roomId: new URL(socket.url()).pathname.split("/").at(-2),
            payload: {},
          }),
        );
    });
    await login(page, "Host");
    await closeExistingRoom(page);
    await page.getByRole("button", { name: "开启放映室" }).click();
    await page.route("**/api/v1/admin/program", async (route) => {
      const prepared = ready;
      if (prepared) {
        pending = true;
        await delayed;
      }
      await route.fulfill({
        json: {
          id: queue,
          state: "active",
          currentItemId: null,
          items: [
            {
              id: episode,
              queueId: queue,
              position: 0,
              displayName: title,
              catalogVersionId: null,
              transferId: null,
              pinned: false,
              mediaId: prepared ? mediaId : null,
              preparationState: prepared ? "ready" : "pending",
              playbackState: "incomplete",
              watchCoverage: {
                historyId: episode,
                coveredMs: 16400,
                coveredRatio: 0.27,
                resumePositionSec: 16.4,
              },
            },
          ],
        },
      });
    });
    await page.route("**/api/v1/media", (route) =>
      route.fulfill({
        json: [
          {
            id: "separate",
            displayName: ready ? "更新后的花絮" : "花絮",
            state: "published",
            inActiveProgram: false,
          },
          ...(ready
            ? [
                {
                  id: mediaId,
                  displayName: title,
                  state: "published",
                  inActiveProgram: true,
                },
              ]
            : []),
        ],
      }),
    );
    await page.getByRole("button", { name: "进入主持房间" }).click();
    await expect(page.getByText("同步在线", { exact: true })).toBeVisible();
    const options = page.getByLabel("选择点播影片");
    await expect(options.locator('option[value="separate"]')).toHaveText(
      "花絮",
    );
    ready = true;
    expect(notify).toBeDefined();
    notify!();
    await expect(options.locator('option[value="separate"]')).toHaveText(
      "更新后的花絮",
    );
    await expect.poll(() => pending).toBe(true);
    const standalone = options.locator('option[value="' + mediaId + '"]');
    await expect(standalone).toHaveCount(0);
    resume();
    await expect(
      options.locator('option[value="queue:' + episode + '"]'),
    ).toContainText("继续 0:16");
    await expect(standalone).toHaveCount(0);
    await page.getByRole("button", { name: "选片", exact: true }).click();
    const search = page.getByLabel("搜索片库");
    await search.fill("第8集");
    const fullName = page.locator(".film-picker .room-program-copy > strong");
    await expect(fullName).toHaveText(title);
    expect(
      await fullName.evaluate(
        (e) =>
          e.scrollWidth <= e.clientWidth + 1 &&
          e.scrollHeight <= e.clientHeight + 1,
      ),
    ).toBe(true);
    await search.fill("01");
    await expect(page.getByText("没有匹配的影片")).toBeVisible();
    await search.fill("#1");
    await expect(page.getByRole("button", { name: "继续 0:16" })).toBeEnabled();
    await page.getByRole("button", { name: "清空搜索" }).click();
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("选片面板")).toHaveCount(0);
    await page.route("**/api/v1/rooms/*/live/status", (route) =>
      route.fulfill({
        json: {
          sourceType: "obs",
          state: "offline",
          hasVideo: true,
          hasAudio: false,
          videoCodec: "H264",
          videoTrackCount: 1,
          audioTrackCount: 0,
          sourceHealth: "unknown",
          sourceBitrateMbps: null,
          sourcePacketLossPercent: null,
          checkedAt: new Date().toISOString(),
        },
      }),
    );
    await page.getByRole("button", { name: "切换直播" }).click();
    await expect(page.locator(".director-warning").first()).toContainText(
      "缺少音轨",
    );
    await page.getByRole("button", { name: "选片", exact: true }).click();
    await expect(page.locator(".film-tally")).toContainText("缺少音轨");
    await expect(page.getByText("直播仍在继续")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    resume();
    await closeExistingRoom(page).catch(() => undefined);
  }
});

test.describe("room media recovery", () => {
  test.skip(
    ({ browserName }) => browserName !== "chromium",
    "Chromium network interception",
  );

  async function withRoom(
    browser: Browser,
    check: (host: Page, viewer: Page) => Promise<void>,
  ) {
    const host = await createClient(browser, { serviceWorkers: "block" });
    const viewer = await createClient(browser, { serviceWorkers: "block" });
    try {
      await login(host.page, "Host");
      await closeExistingRoom(host.page);
      await host.page.getByRole("button", { name: /开启放映室/ }).click();
      await host.page.getByRole("button", { name: "进入主持房间" }).click();
      await login(viewer.page, "Simple");
      for (const { page } of [host, viewer])
        await expect(page.getByText("同步在线", { exact: true })).toBeVisible();
      await check(host.page, viewer.page);
      for (const { evidence } of [host, viewer])
        expect(evidence.pageErrors).toEqual([]);
    } finally {
      await closeExistingRoom(host.page).catch(() => undefined);
      await Promise.all([host.context.close(), viewer.context.close()]);
    }
  }

  test("immersive dock stays at the bottom, hides on pause and keeps joined seats following", async ({
    browser,
  }) => {
    await withRoom(browser, async (host, viewer) => {
      await host.getByLabel("选择点播影片").selectOption(mediaId);
      const wait = viewer.getByRole("button", { name: "等待主持人" });
      await expect(wait).toBeDisabled();
      await host.getByRole("button", { name: "▶ 播放" }).click();
      await viewer.getByRole("button", { name: "跟随播放" }).click();
      const video = viewer.locator(".room-picture video");
      await expect(video).toHaveJSProperty("paused", false);
      await viewer.setViewportSize({ width: 820, height: 390 });
      for (const [page, mode] of [
        [host, "网页全屏"],
        [viewer, "屏幕全屏"],
      ] as const) {
        await page.getByRole("button", { name: mode, exact: true }).click();
        await expect(page.locator(".room-shell")).toHaveAttribute(
          "data-immersive",
          "true",
        );
        await expect(page.locator(".room-header")).toBeHidden();
        await expect(page.locator(".screen-meta")).toBeHidden();
        const bar = await page.locator(".room-transport").boundingBox();
        const voice = await page.locator(".audience-panel").boundingBox();
        if (!bar || !voice) throw new Error("Missing immersive dock");
        expect(bar.height).toBeLessThanOrEqual(page === host ? 88 : 76);
        expect(voice.y).toBeGreaterThanOrEqual(bar.y);
        expect(voice.y + voice.height).toBeLessThanOrEqual(bar.y + bar.height);
      }
      await host.mouse.move(200, 100);
      await host.getByRole("button", { name: "Ⅱ 暂停" }).click();
      await expect(wait).toBeDisabled();
      await expect(video).toHaveJSProperty("paused", true);
      const shell = viewer.locator(".room-shell");
      await expect(shell).toHaveAttribute("data-controls", "hidden", {
        timeout: 3400,
      });
      await viewer.mouse.move(210, 110);
      await viewer.getByRole("button", { name: "展开同场观众" }).click();
      await viewer.getByRole("button", { name: "调节 Host 收听音量" }).click();
      await viewer.waitForTimeout(1850);
      await expect(shell).not.toHaveAttribute("data-controls", "hidden");
      await expect(viewer.locator(".seat-mixer")).toBeInViewport();
      await viewer.getByRole("button", { name: "收起同场观众" }).click();
      await host.mouse.move(240, 110);
      await host.getByRole("button", { name: "▶ 播放" }).click();
      await expect(video).toHaveJSProperty("paused", false);
      await expect(viewer.locator(".room-follows")).toBeVisible();
    });
  });

  test("4010 stops both playing videos without a DELETE acknowledgement", async ({
    browser,
  }) => {
    await withRoom(browser, async (host, viewer) => {
      await host.getByLabel("选择点播影片").selectOption(mediaId);
      const videos: JSHandle<HTMLVideoElement>[] = [];
      for (const page of [host, viewer]) {
        await expect(page.locator("video")).toHaveAttribute(
          "data-media-id",
          mediaId,
        );
        // Retain the actual element: removing a video from the DOM isn't a pause assertion.
        videos.push(
          await page
            .locator("video")
            .evaluateHandle((video) => video as HTMLVideoElement),
        );
      }
      await host.getByRole("button", { name: "▶ 播放", exact: true }).click();
      await viewer.getByRole("button", { name: "跟随播放" }).click();
      for (const video of videos)
        await expect
          .poll(() => video.evaluate((v) => !v.paused && v.currentTime > 0.2))
          .toBe(true);

      let closed = false;
      let allowClose!: () => void;
      const confirmed = new Promise<void>((resolve) => {
        allowClose = resolve;
      });
      await host.route("**/api/v1/rooms/*", async (route) => {
        if (route.request().method() !== "DELETE") return route.continue();
        await confirmed;
        closed = (await route.fetch()).ok();
        // Keep the HTTP result from racing ahead of the real server's close frame.
        await host
          .waitForURL(/\/admin$/)
          .finally(() => route.abort("connectionreset"));
      });
      await host.getByRole("button", { name: "关闭房间" }).click();
      await host
        .getByRole("dialog")
        .getByRole("button", { name: "关闭放映室" })
        .click();
      try {
        await expect
          .poll(() => videos[0]!.evaluate((v) => v.paused && v.muted))
          .toBe(true);
        expect(await videos[1]!.evaluate((v) => v.paused)).toBe(false);
      } finally {
        allowClose();
      }
      await expect(host).toHaveURL(/\/admin$/);
      await expect(viewer).toHaveURL(origin + "/");
      await expect.poll(() => closed).toBe(true);
      for (const video of videos)
        expect(await video.evaluate((v) => v.paused && v.muted)).toBe(true);
    });
  });

  test("OBS rotation with a lost receipt only refetches the secret; a stalled audience signal read expires", async ({
    browser,
  }) => {
    await withRoom(browser, async (host, viewer) => {
      let reads = 0;
      let rotations = 0;
      let stalled = true;
      let aborted = false;
      await viewer.route("**/api/v1/rooms/*/live/status", async (route) => {
        if (stalled) {
          stalled = false;
          const request = route.request();
          await viewer.waitForEvent("requestfailed", {
            predicate: (failure) => failure === request,
            timeout: 9000,
          });
          aborted = true;
          return;
        }
        return route.fulfill({
          json: {
            state: "online",
            sourceType: "obs",
            hasVideo: true,
            hasAudio: true,
            videoTrackCount: 1,
            audioTrackCount: 1,
            sourceHealth: "good",
            checkedAt: new Date().toISOString(),
          },
        });
      });
      await host.route("**/api/v1/rooms/*/live/publish-config", (route) => {
        if (++reads === 2) return route.abort("connectionreset");
        return route.fulfill({
          json: {
            url: origin + "/sample/" + (rotations ? "after" : "before"),
            token: "test-only",
          },
        });
      });
      await host.route("**/api/v1/admin/obs-credentials/rotate", (route) => {
        rotations++;
        return route.abort("connectionreset");
      });
      await host.getByRole("button", { name: "切换直播" }).click();
      const address = host.locator(".publish-field code").first();
      await expect(address).toContainText("/sample/before");
      await host.getByRole("button", { name: "重置推流凭据" }).click();
      const confirm = host.getByRole("dialog");
      await confirm.getByRole("textbox").fill("重新生成OBS配置");
      await confirm
        .getByRole("button", { name: "重置凭据", exact: true })
        .click();
      const retry = host.getByRole("button", { name: "重新获取配置" });
      await expect(retry).toBeVisible();
      await expect(
        host.getByRole("button", { name: /复制推流地址|复制地址和密钥/ }),
      ).toHaveCount(0);
      await retry.click();
      await expect(address).toContainText("/sample/after");
      expect(reads).toBe(3);
      expect(rotations).toBe(1);
      await expect(viewer.getByText("直播已开始")).toBeVisible();
      expect(aborted).toBe(true);
    });
  });

  for (const code of ["LIVE_SOURCE_PENDING", "LIVE_DRAINING"]) {
    test(`WHEP ${code} waits for fresh online status before retrying`, async ({
      browser,
    }) => {
      await withRoom(browser, async (host, viewer) => {
        let attempts = 0;
        let checks = 0;
        let release!: () => void;
        const slowStatus = new Promise<void>((resolve) => {
          release = resolve;
        });
        const online = {
          state: "online",
          sourceType: "tab",
          hasVideo: true,
          hasAudio: true,
          videoTrackCount: 1,
          audioTrackCount: 1,
          sourceHealth: "good",
          sourceBitrateMbps: 5,
          sourcePacketLossPercent: 0,
          checkedAt: new Date().toISOString(),
        };
        await viewer.route("**/api/v1/rooms/*/live/status", async (route) => {
          if (attempts > 0 && ++checks === 1) {
            await slowStatus;
            if (code === "LIVE_SOURCE_PENDING")
              return route.fulfill({
                json: {
                  ...online,
                  state: "offline",
                  hasAudio: false,
                  hasVideo: false,
                  videoTrackCount: 0,
                  audioTrackCount: 0,
                },
              });
          }
          return route.fulfill({ json: online });
        });
        await viewer.route("**/api/v1/rooms/*/credentials", async (route) => {
          if (
            route.request().method() !== "POST" ||
            (route.request().postDataJSON() as { purpose?: string }).purpose !==
              "whep"
          )
            return route.continue();
          if (++attempts === 1)
            return route.fulfill({
              status: 409,
              json: { error: { code, message: "source pending" } },
            });
          return route.fulfill({ status: 403, json: {} });
        });
        await host.getByRole("button", { name: "切换直播" }).click();
        await expect(viewer.getByText("直播已开始")).toBeVisible();
        await viewer
          .getByRole("button", { name: "观看直播", exact: true })
          .click();
        try {
          await expect.poll(() => checks).toBe(1);
          await expect(viewer.locator(".room-transport")).toBeVisible();
          await viewer.getByRole("button", { name: "观看直播" }).click();
          // Longer than the 900ms retry delay, shorter than a fresh status poll.
          await viewer.waitForTimeout(1150);
          expect(attempts).toBe(1);
          expect(checks).toBe(1);
        } finally {
          release();
        }
        await expect(viewer.getByText(/直播访问权限已失效/)).toBeVisible();
        const deniedAt = checks;
        await expect.poll(() => checks).toBeGreaterThan(deniedAt);
        expect(attempts).toBe(2);
      });
    });
  }

  for (const status of [401, 403]) {
    const stall = status === 401;
    test(`WHEP ${stall ? "timeout aborts stalled request then " : ""}${status} allows explicit recovery`, async ({
      browser,
    }) => {
      await withRoom(browser, async (host, viewer) => {
        await viewer.route("**/api/v1/rooms/*/live/status", (route) =>
          route.fulfill({
            json: {
              state: "online",
              hasVideo: true,
              hasAudio: true,
              videoTrackCount: 1,
              audioTrackCount: 1,
              sourceHealth: "good",
              sourceBitrateMbps: 5,
              sourcePacketLossPercent: 0,
              checkedAt: new Date().toISOString(),
            },
          }),
        );
        let attempts = 0;
        let abortedAfterMs = 0;
        await viewer.route("**/api/v1/rooms/*/credentials", async (route) => {
          const request = route.request();
          if (
            request.method() !== "POST" ||
            (request.postDataJSON() as { purpose?: string }).purpose !== "whep"
          )
            return route.continue();
          attempts++;
          if (stall && attempts === 1) {
            const started = Date.now();
            await viewer.waitForEvent("requestfailed", {
              predicate: (failed) => failed === request,
              timeout: 16_000,
            });
            abortedAfterMs = Date.now() - started;
            return;
          }
          await route.fulfill({ status, json: {} });
        });
        await host.getByRole("button", { name: "切换直播" }).click();
        await expect(viewer.getByText("直播已开始")).toBeVisible();
        await viewer
          .getByRole("button", { name: "观看直播", exact: true })
          .click();
        if (stall) {
          await expect
            .poll(() => abortedAfterMs, { timeout: 17_000 })
            .toBeGreaterThan(11_000);
        }
        const denied = viewer.getByText(/直播访问权限已失效/);
        await expect(denied).toBeVisible();
        expect(attempts).toBe(stall ? 2 : 1);
        await viewer.getByRole("button", { name: "观看直播" }).click();
        await expect.poll(() => attempts).toBe(stall ? 3 : 2);
        await expect(denied).toBeVisible();
      });
    });
  }
});

async function login(page: Page, username: "Host" | "Simple"): Promise<void> {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("账户名称").fill(username);
  await page
    .getByLabel("账户密码")
    .fill(username === "Host" ? hostPassword : viewerPassword);
  await page.getByRole("button", { name: /进入放映室/ }).click();
  await expect(page.getByLabel("账户密码")).not.toBeVisible();
}

async function closeExistingRoom(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const session = await fetch("/api/v1/auth/session", {
      credentials: "same-origin",
    });
    if (!session.ok) return;
    const body = (await session.json()) as { csrfToken: string };
    const active = await fetch("/api/v1/admin/active-room", {
      credentials: "same-origin",
    });
    if (!active.ok || !(await active.json())) return;
    const response = await fetch("/api/v1/admin/active-room", {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "x-csrf-token": body.csrfToken },
    });
    if (!response.ok)
      throw new Error(`Local fixture room cleanup: ${response.status}`);
  });
  // A fresh reload aligns the UI's CSRF token with the local cleanup operation.
  await page.goto("/admin");
}

async function seekWithKeyboard(page: Page, position: number): Promise<void> {
  const slider = page.getByRole("slider", { name: "播放进度" });
  await slider.fill(String(position));
  // End a supported keyboard gesture without shifting the selected target.
  await slider.press("ArrowRight");
  await slider.press("ArrowLeft");
}

async function seekWithPointer(page: Page, position: number): Promise<void> {
  const slider = page.getByRole("slider", { name: "播放进度" });
  const box = await slider.boundingBox();
  if (!box) throw new Error("Playback slider is not visible");
  const metrics = await slider.evaluate((element) => {
    const input = element as HTMLInputElement;
    const style = getComputedStyle(input);
    const thumbWidths = ["::-webkit-slider-thumb", "::-moz-range-thumb"].map(
      (pseudo) => Number.parseFloat(getComputedStyle(input, pseudo).width),
    );
    return {
      min: Number(input.min),
      max: Number(input.max),
      step: Number(input.step),
      leftInset:
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.paddingLeft),
      rightInset:
        Number.parseFloat(style.borderRightWidth) +
        Number.parseFloat(style.paddingRight),
      // Some engines report the input's width for an unsupported pseudo-element.
      thumbWidth: thumbWidths.find((width) => width > 0 && width <= 64) ?? 16,
    };
  });
  const trackStart = box.x + metrics.leftInset + metrics.thumbWidth / 2;
  const trackWidth =
    box.width - metrics.leftInset - metrics.rightInset - metrics.thumbWidth;
  // Native pointer coordinates are quantized to physical pixels; one pixel can
  // represent more than the input's 0.1s step. This bounds only the gesture, not
  // the unchanged 0.3s actual-frame or 0.5s synchronization assertions.
  const pointerTolerance = Math.max(
    metrics.step / 2 + 0.001,
    (metrics.max - metrics.min) / trackWidth,
  );
  let pixelsPerSecond = trackWidth / (metrics.max - metrics.min);
  let x = trackStart + (position - metrics.min) * pixelsPerSecond;
  const samples: Array<{ x: number; value: number }> = [];
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.down();
  try {
    // Native range geometry differs across engines. Calibrate only with real
    // pointer movement while held down; do not assign a value or fake an event.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const value = Number(await slider.inputValue());
      samples.push({ x, value });
      if (Math.abs(value - position) <= pointerTolerance) break;
      const previous = samples.at(-2);
      if (previous && Math.abs(value - previous.value) >= metrics.step) {
        const measured = (x - previous.x) / (value - previous.value);
        if (Number.isFinite(measured) && measured > 0)
          pixelsPerSecond = measured;
      }
      x = Math.max(
        box.x + metrics.leftInset,
        Math.min(
          box.x + box.width - metrics.rightInset,
          x + (position - value) * pixelsPerSecond,
        ),
      );
      await page.mouse.move(x, box.y + box.height / 2);
    }
    expect(
      Math.abs(Number(await slider.inputValue()) - position),
      `Pointer must select the intended time before commit: ${JSON.stringify(samples)}`,
    ).toBeLessThanOrEqual(pointerTolerance);
  } finally {
    await page.mouse.up();
    await test.info().attach(`pointer-target-${position}`, {
      body: JSON.stringify(
        { position, metrics, pointerTolerance, samples },
        null,
        2,
      ),
      contentType: "application/json",
    });
  }
}

async function createClient(
  browser: Browser,
  contextOptions: BrowserContextOptions = {},
): Promise<{ context: BrowserContext; page: Page; evidence: Evidence }> {
  const context = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    ...contextOptions,
  });
  const page = await context.newPage();
  const evidence: Evidence = {
    snapshots: [],
    clocks: [],
    mediaResponses: [],
    pageErrors: [],
  };
  page.on("pageerror", (error) =>
    evidence.pageErrors.push(
      error.message.replace(
        /([?&](?:access_token|token|s|jwt)=)[^\s&"']+/gi,
        "$1[redacted]",
      ),
    ),
  );
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/media-files/") || path.endsWith("/content")) {
      const headers = response.headers();
      evidence.mediaResponses.push({
        path,
        status: response.status(),
        contentRange: headers["content-range"],
        mime: headers["content-type"],
      });
    }
  });
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      try {
        const message = JSON.parse(String(payload)) as {
          type: string;
          payload: RoomSnapshot | { currentSnapshot: RoomSnapshot };
        };
        if (message.type === "clock.pong") {
          const pong = message.payload as unknown as {
            clientSentAtMs: number;
            serverReceivedAtMs: number;
            serverSentAtMs: number;
          };
          const receivedAtMs = Date.now();
          evidence.clocks.push({
            offsetMs:
              (pong.serverReceivedAtMs -
                pong.clientSentAtMs +
                (pong.serverSentAtMs - receivedAtMs)) /
              2,
            roundTripMs:
              receivedAtMs -
              pong.clientSentAtMs -
              (pong.serverSentAtMs - pong.serverReceivedAtMs),
          });
        }
        const snapshot =
          message.type === "room.snapshot"
            ? (message.payload as RoomSnapshot)
            : message.type === "room.command.applied"
              ? (message.payload as { currentSnapshot: RoomSnapshot })
                  .currentSnapshot
              : undefined;
        if (snapshot)
          evidence.snapshots.push({ receivedAtMs: Date.now(), snapshot });
      } catch {
        /* Non-JSON frames cannot create playback evidence. */
      }
    }),
  );
  await page.addInitScript(() => {
    const observed = new WeakSet<HTMLVideoElement>();
    const frames: Array<{
      mediaTime: number;
      presentedFrames: number;
      observedAtMs: number;
      expectedDisplayAtMs: number;
      paused: boolean;
    }> = [];
    const events: MediaEventObservation[] = [];
    const originMs = performance.timeOrigin;
    Object.assign(window, {
      __playerGateOrigin: originMs,
      __playerGateFrames: frames,
      __playerGateMediaEvents: events,
    });
    const scan = () => {
      for (const video of document.querySelectorAll("video")) {
        if (
          observed.has(video) ||
          typeof video.requestVideoFrameCallback !== "function"
        )
          continue;
        observed.add(video);
        for (const event of [
          "seeking",
          "seeked",
          "waiting",
          "stalled",
          "ratechange",
          "playing",
          "pause",
        ]) {
          video.addEventListener(event, () => {
            events.push({
              event,
              observedAtMs: originMs + performance.now(),
              mediaTime: video.currentTime,
              playbackRate: video.playbackRate,
            });
            if (events.length > 2000) events.splice(0, events.length - 2000);
          });
        }
        const frame = (now: number, metadata: VideoFrameCallbackMetadata) => {
          frames.push({
            mediaTime: metadata.mediaTime,
            presentedFrames: metadata.presentedFrames,
            observedAtMs: originMs + now,
            expectedDisplayAtMs: originMs + metadata.expectedDisplayTime,
            paused: video.paused,
          });
          if (frames.length > 2000) frames.splice(0, frames.length - 2000);
          if (video.isConnected) video.requestVideoFrameCallback(frame);
        };
        video.requestVideoFrameCallback(frame);
      }
    };
    new MutationObserver(scan).observe(document, {
      childList: true,
      subtree: true,
    });
    scan();
  });
  return { context, page, evidence };
}

function quantile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return (
    sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ??
    Number.POSITIVE_INFINITY
  );
}

async function latestFrame(page: Page): Promise<PresentedFrame | null> {
  return page.evaluate(() => {
    const frameWindow = window as unknown as {
      __playerGateFrames?: PresentedFrame[];
    };
    return frameWindow.__playerGateFrames?.at(-1) ?? null;
  });
}

async function driftFromAuthority(
  page: Page,
  evidence: Evidence,
): Promise<number> {
  const frame = await latestFrame(page);
  const latest = evidence.snapshots.at(-1);
  const transport = latest?.snapshot.transport;
  if (!frame || !latest || !transport) return Number.POSITIVE_INFINITY;
  // A snapshot's Node-side receive timestamp includes browser/automation event
  // delivery delay and can underestimate a slow startup's real residual. Use
  // independently observed low-RTT clock exchanges, just like the long-window
  // gate, and the frame's expected display timestamp rather than a setter.
  const clocks = evidence.clocks
    .filter(
      (sample) => Number.isFinite(sample.offsetMs) && sample.roundTripMs >= 0,
    )
    .sort((left, right) => left.roundTripMs - right.roundTripMs)
    .slice(0, 3);
  if (clocks.length === 0) return Number.POSITIVE_INFINITY;
  const offsetMs = quantile(
    clocks.map((sample) => sample.offsetMs),
    0.5,
  );
  const serverFrameTime = frame.expectedDisplayAtMs + offsetMs;
  if (serverFrameTime < transport.anchoredAtServerMs)
    return Number.POSITIVE_INFINITY;
  const target =
    transport.positionSec +
    (transport.state === "playing"
      ? ((serverFrameTime - transport.anchoredAtServerMs) * transport.rate) /
        1000
      : 0);
  return Math.abs(frame.mediaTime - target);
}

async function attachEvidence(
  testInfo: TestInfo,
  name: string,
  client: Awaited<ReturnType<typeof createClient>>,
): Promise<void> {
  const frames = await client.page
    .evaluate(
      () =>
        (window as unknown as { __playerGateFrames?: PresentedFrame[] })
          .__playerGateFrames ?? [],
    )
    .catch(() => []);
  const playerState = await client.page
    .evaluate(() => {
      const video = document.querySelector("video");
      const stored = (key: string): unknown => {
        try {
          const value = sessionStorage.getItem(key);
          return value ? (JSON.parse(value) as unknown) : null;
        } catch {
          return null;
        }
      };
      const ranges = (value: TimeRanges) =>
        Array.from({ length: value.length }, (_, index) => [
          value.start(index),
          value.end(index),
        ]);
      const rectangle = video?.getBoundingClientRect();
      const style = video ? getComputedStyle(video) : null;
      return {
        visibility: document.visibilityState,
        layout: {
          focused: document.hasFocus(),
          viewport: [window.innerWidth, window.innerHeight],
          scroll: [window.scrollX, window.scrollY],
          videoRectangle: rectangle
            ? {
                x: rectangle.x,
                y: rectangle.y,
                width: rectangle.width,
                height: rectangle.height,
                top: rectangle.top,
                right: rectangle.right,
                bottom: rectangle.bottom,
                left: rectangle.left,
              }
            : null,
          videoDisplay: style?.display ?? null,
          videoVisibility: style?.visibility ?? null,
          videoOpacity: style?.opacity ?? null,
        },
        video: video
          ? {
              currentTime: video.currentTime,
              duration: video.duration,
              paused: video.paused,
              seeking: video.seeking,
              readyState: video.readyState,
              networkState: video.networkState,
              playbackRate: video.playbackRate,
              buffered: ranges(video.buffered),
              seekable: ranges(video.seekable),
              error: video.error
                ? { code: video.error.code, message: video.error.message }
                : null,
            }
          : null,
        playbackTrace: stored("simplewatch.playback-trace"),
        programDiagnostics: stored("simplewatch.program-diagnostics"),
      };
    })
    .catch(() => null);
  await testInfo.attach(`${name}-player-evidence`, {
    body: JSON.stringify({ ...client.evidence, frames, playerState }, null, 2),
    contentType: "application/json",
  });
  // The test status is finalized only after finally returns. Always capture the
  // current page here so a failed assertion is not illustrated by room cleanup.
  const screenshot = await client.page.screenshot({
    path: testInfo.outputPath(`${name}-before-cleanup.png`),
  });
  await testInfo.attach(`${name}-before-cleanup`, {
    body: screenshot,
    contentType: "image/png",
  });
}
