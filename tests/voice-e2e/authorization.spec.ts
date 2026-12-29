import { randomUUID } from "node:crypto";

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { VOICE_CHANNEL_ID } from "../../apps/api/src/services/account-voice.js";
import {
  connections,
  expectChannelSize,
  participants,
  rtc,
} from "./channel.js";

import { processOutboxItem } from "../../apps/worker/src/process-outbox.js";
import {
  closeFixtureRoom,
  logoutFixtureSession,
  stopFixturePageActivity,
} from "./cleanup.js";
import {
  channelDock,
  openVoiceSettings,
  closeVoiceSettings,
  expectVoiceJoined as voiceJoined,
  leaveChannel,
  joinChannel,
} from "./voice-ui.js";

// These are isolated runner fixtures, never production endpoints or credentials.
const origin = "https://127.0.0.1:18443";
const hostPassword = "player-host-test-password-24-characters";
const viewerPassword = "player-viewer-test-password-24-characters";

interface Client {
  context: BrowserContext;
  page: Page;
}
interface Session {
  csrfToken: string;
  account: { id: string };
}
interface Participant {
  identity: string;
  sid: string;
  name: string;
}

async function client(browser: Browser): Promise<Client> {
  const context = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
  });
  return { context, page: await context.newPage() };
}

async function login(page: Page, username: string) {
  await page.goto("/");
  await page.getByLabel("账户名称").fill(username);
  await page
    .getByLabel("账户密码")
    .fill(username === "Host" ? hostPassword : viewerPassword);
  await page.getByRole("button", { name: /进入放映室/ }).click();
}

async function createRoom(host: Client): Promise<string> {
  await login(host.page, "Host");
  await expect(
    host.page.getByRole("heading", { name: "放映控制", exact: true }),
  ).toBeVisible();
  const create = host.page.getByRole("button", { name: /开启放映室/ });
  const close = host.page.getByRole("button", { name: "强制关闭房间" });
  await expect(create.or(close)).toBeVisible();
  if (await close.isVisible()) {
    await close.click();
    await host.page
      .getByRole("dialog")
      .getByRole("button", { name: "关闭放映室", exact: true })
      .click();
    await expect(create).toBeVisible();
  }
  await create.click();
  await host.page.getByRole("button", { name: "进入主持房间" }).click();
  await expect(host.page).toHaveURL(/\/room\//);
  await voiceJoined(host.page);
  const roomId = new URL(host.page.url()).pathname.split("/").at(-1);
  if (!roomId) throw new Error("Isolated voice test room was not created");
  return roomId;
}

async function participant(name: string, replaced?: Participant) {
  if (replaced)
    await expect
      .poll(async () =>
        (await participants()).some(
          (entry) => entry.identity === replaced.identity,
        ),
      )
      .toBe(false);
  await expect
    .poll(
      async () =>
        (await participants()).filter((entry) => entry.name === name).length,
    )
    .toBe(1);
  const value = (await participants()).find((entry) => entry.name === name);
  if (!value) throw new Error(`Missing isolated RTC participant: ${name}`);
  expect(value.identity).toMatch(/^v3:[0-9a-f-]{36}:[0-9a-f-]{36}$/);
  return value;
}

function accountId(participant: Participant) {
  const id = participant.identity.split(":")[1];
  if (!id) throw new Error("Missing account id in voice identity");
  return id;
}

async function sameConnection(value: Participant) {
  await expect
    .poll(
      async () =>
        (await participants()).find(
          (entry) => entry.identity === value.identity,
        )?.sid,
    )
    .toBe(value.sid);
}

async function cannotIssueVoice(
  context: BrowserContext,
  previous: Participant,
  loggedOut = false,
) {
  const sessionResponse = await context.request.get("/api/v1/voice/session");
  expect(sessionResponse.status()).toBe(loggedOut ? 401 : 200);
  const session = loggedOut
    ? null
    : ((await sessionResponse.json()) as Session);
  if (session) expect(session.account.id).toBe(accountId(previous));
  const result = await context.request.post("/api/v1/voice/credentials", {
    headers: {
      origin,
      ...(session ? { "x-csrf-token": session.csrfToken } : {}),
    },
    data: {
      accountId: accountId(previous),
      previousIdentity: previous.identity,
    },
  });
  expect(result.status()).toBe(loggedOut ? 401 : 409);
  expect(
    ((await result.json()) as { error: { code: string } }).error.code,
  ).toBe(loggedOut ? "UNAUTHORIZED" : "VOICE_REPLACED");
}

async function closeRoom(host: Client) {
  await host.page
    .getByRole("button", { name: "关闭房间", exact: true })
    .click();
  await host.page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭放映室", exact: true })
    .click();
  await expect(host.page).toHaveURL(/\/admin$/);
}

async function cleanup(
  clients: Client[],
  host: Client,
  roomId: string | undefined,
) {
  const failures: unknown[] = [];
  try {
    await stopFixturePageActivity(clients.map((current) => current.context));
    if (roomId) {
      await closeFixtureRoom(host.context, roomId, true);
    }
  } catch (error) {
    failures.push(error);
  }
  // Context.close alone leaves account sessions and waiting queue entries alive.
  for (const current of [...clients].reverse()) {
    try {
      await logoutFixtureSession(current.context);
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await current.context.close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  await expectChannelSize(0);
  if (failures.length)
    throw new AggregateError(failures, "Voice gate cleanup failed");
}

test("six accounts share one channel before, during and after a full six-person screening", async ({
  browser,
}) => {
  const host = await client(browser);
  const clients = [host];
  const addViewer = async (name: string) => {
    const viewer = await client(browser);
    clients.push(viewer);
    await login(viewer.page, name);
    await voiceJoined(viewer.page);
    return viewer.page;
  };
  let roomId: string | undefined;
  try {
    const first = await addViewer("Simple");
    const second = await addViewer("FJ233");
    await expect(
      first.getByRole("heading", { name: "放映室尚未开放" }),
    ).toBeVisible();
    await expectChannelSize(2);
    const beforeHost = await connections();
    const earlyAudio = second.locator(
      'audio[data-simplewatch-voice="playout-bridge"]',
    );
    await channelDock(first)
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(earlyAudio).toHaveCount(1);
    await first.getByRole("link", { name: "声音与设备" }).click();
    await expect(first).toHaveURL(origin + "/settings");
    await voiceJoined(first);
    await expect(earlyAudio).toHaveCount(1);
    await channelDock(first)
      .getByRole("button", { name: "关闭麦克风", exact: true })
      .click();
    await expect(earlyAudio).toHaveCount(0);
    expect(await connections()).toEqual(beforeHost);
    await first.getByRole("link", { name: "SimpleWatch 门厅" }).click();
    await expect(first).toHaveURL(origin + "/");

    await login(host.page, "Host");
    await expect(host.page).toHaveURL(origin + "/admin");
    await voiceJoined(host.page);
    const hostVoice = await participant("Host");
    await host.page
      .getByRole("link", { name: "云端片库", exact: true })
      .click();
    await expect(host.page).toHaveURL(origin + "/admin?view=cloud-library");
    await voiceJoined(host.page);
    await sameConnection(hostVoice);
    await host.page.getByRole("link", { name: "放映", exact: true }).click();
    const settings = await openVoiceSettings(first);
    const callVolume = settings.getByRole("slider", {
      name: "语音总音量",
      exact: true,
    });
    await callVolume.fill("64");
    await host.page.getByRole("button", { name: "开启放映室" }).click();
    const enter = host.page.getByRole("button", { name: "进入主持房间" });
    await expect(enter).toBeVisible();
    await sameConnection(hostVoice);
    await enter.click();
    await expect(host.page).toHaveURL(/\/room\//);
    roomId = new URL(host.page.url()).pathname.split("/").at(-1);
    if (!roomId) throw new Error("Missing screening id");
    await expect(
      first.locator(".room-shell:not(.join-room-shell)"),
    ).toBeAttached();
    await expect(settings).toBeVisible();
    await expect(callVolume).toHaveValue("64");
    await callVolume.fill("51");
    await closeVoiceSettings(first);
    await expect(first.locator(".channel-dock")).toHaveCount(0);
    for (const page of [
      first,
      second,
      await addViewer("Conflict"),
      await addViewer("Fpliy"),
    ])
      await expect(page).toHaveURL(host.page.url());
    await expect(host.page.locator(".seat-list li")).toHaveCount(5);
    const sixth = await addViewer("Lorrence");
    await expect(sixth).toHaveURL(host.page.url());
    await expect(
      host.page.locator(".seat-list li[data-screening=true]"),
    ).toHaveCount(6);
    await expectChannelSize(6);
    await expect(host.page.locator(".seat-list li")).toHaveCount(6);
    await expect(
      host.page.locator(".seat-list li[data-voice=true]"),
    ).toHaveCount(6);
    await expect(host.page.locator(".room-online-count")).toHaveAttribute(
      "aria-label",
      "6 人在线",
    );
    await expect(host.page.locator(".channel-attendance")).toHaveCount(0);
    const full = await connections();
    expect(full).toEqual(
      expect.arrayContaining([
        ...beforeHost,
        {
          name: hostVoice.name,
          sid: hostVoice.sid,
          identity: hostVoice.identity,
        },
      ]),
    );
    expect(full.map(({ name }) => name).sort()).toEqual(
      ["Host", "Simple", "FJ233", "Conflict", "Fpliy", "Lorrence"].sort(),
    );
    expect(
      (await participants()).every((entry) => entry.tracks.length === 0),
    ).toBe(true);
    await expect(host.page.locator(".seat-list li")).toHaveCount(6);
    await host.page
      .getByRole("button", { name: "调节 Lorrence 收听音量" })
      .click();
    const roster = host.page.getByRole("dialog", { name: "Lorrence 收听音量" });
    const sixthVolume = roster.getByRole("slider", {
      name: "Lorrence 收听音量",
    });
    await sixthVolume.fill("75");
    await expect(sixthVolume).toHaveValue("75");
    await roster.getByRole("button", { name: "关闭收听音量" }).click();
    await sixth
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await participants()).find((entry) => entry.name === "Lorrence")
            ?.tracks.length,
      )
      .toBe(1);
    const bridge = host.page.locator(
      'audio[data-simplewatch-voice="playout-bridge"]',
    );
    await expect(bridge).toHaveCount(1);
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await Promise.all(
      clients
        .slice(1)
        .map(({ page }) =>
          page.getByRole("button", { name: "跟随播放", exact: true }).click(),
        ),
    );
    const positions = () =>
      Promise.all(
        clients.map(({ page }) =>
          page
            .locator(".room-picture video")
            .evaluate((v: HTMLVideoElement) =>
              v.paused || !v.videoWidth ? -1 : v.currentTime,
            ),
        ),
      );
    await expect
      .poll(async () => Math.min(...(await positions())))
      .toBeGreaterThan(1);
    const seek = host.page.getByRole("slider", { name: "播放进度" });
    await seek.fill("15");
    await seek.press("ArrowRight");
    await expect
      .poll(async () => Math.min(...(await positions())), { timeout: 10000 })
      .toBeGreaterThan(14);
    await expect
      .poll(async () => {
        const times = await positions();
        return Math.max(...times) - Math.min(...times);
      })
      .toBeLessThan(0.5);
    await expect(bridge).toHaveCount(1);
    await first.getByRole("button", { name: "退出房间", exact: true }).click();
    await first
      .getByRole("dialog")
      .getByRole("button", { name: "离开放映室" })
      .click();
    await expect(
      first.getByRole("heading", { name: "你已主动离开本场" }),
    ).toBeVisible();
    await expect(sixth).toHaveURL(host.page.url());
    await expect(host.page.locator(".seat-list li")).toHaveCount(6);
    await expect(
      host.page.locator(".seat-list li[data-screening=true]"),
    ).toHaveCount(5);
    await host.page
      .locator(".seat-list")
      .getByRole("button", { name: "调节 Lorrence 收听音量" })
      .click();
    const seatMixer = host.page.getByRole("dialog", {
      name: "Lorrence 收听音量",
    });
    await expect(
      seatMixer.getByRole("slider", { name: "Lorrence 收听音量" }),
    ).toHaveValue("75");
    await host.page.keyboard.press("Escape");
    expect(await connections()).toEqual(full);

    await closeRoom(host);
    roomId = undefined;
    for (const { page } of clients) {
      await expect(page).toHaveURL(
        page === host.page ? origin + "/admin" : origin + "/",
      );
      await voiceJoined(page);
    }
    expect(await connections()).toEqual(full);
    await expect(bridge).toHaveCount(1);
    await leaveChannel(sixth);
    await expectChannelSize(5);
    await expect(bridge).toHaveCount(0);
    await expect(host.page.locator(".channel-portraits button")).toHaveCount(5);
    await sixth.reload();
    await expect(
      channelDock(sixth).getByRole("button", { name: "加入语音频道" }),
    ).toBeVisible();
    expect(await connections()).toEqual(
      full.filter((entry) => entry.name !== "Lorrence"),
    );
    await joinChannel(sixth);
    await expectChannelSize(6);
    await expect(
      sixth.getByRole("button", { name: "打开麦克风", exact: true }),
    ).toBeVisible();
    await expect(bridge).toHaveCount(0);
    expect((await participant("Lorrence")).sid).not.toBe(
      full.find((entry) => entry.name === "Lorrence")?.sid,
    );
    await leaveChannel(sixth);
    await sixth.getByRole("button", { name: "退出账户" }).click();
    await expect(sixth.getByLabel("账户名称")).toBeVisible();
    await login(sixth, "Lorrence");
    await voiceJoined(sixth);
    await expectChannelSize(6);
  } finally {
    await cleanup(clients, host, roomId);
  }
});

test("closing the page releases voice, restored login rejoins and logout silences other tabs before server acknowledgement", async ({
  browser,
}) => {
  const viewer = await client(browser);
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  try {
    await login(viewer.page, "Simple");
    await voiceJoined(viewer.page);
    await expectChannelSize(1);
    await viewer.page.close();
    await expectChannelSize(0);
    const micTab = await viewer.context.newPage();
    await micTab.goto("/");
    await voiceJoined(micTab);
    await channelDock(micTab)
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect
      .poll(async () => (await participants())[0]?.tracks.length)
      .toBe(1);
    const logoutTab = await viewer.context.newPage();
    await logoutTab.goto("/");
    await logoutTab.route("**/api/v1/auth/logout", async (route) => {
      await blocked;
      await route.continue();
    });
    await logoutTab
      .getByRole("button", { name: "退出账户", exact: true })
      .click();
    await expect(micTab.getByLabel("账户名称")).toBeVisible();
    await expectChannelSize(0);
    const freshTab = await viewer.context.newPage();
    await freshTab.goto("/");
    await expect(freshTab.getByLabel("账户名称")).toBeVisible();
    await expect(freshTab.locator(".channel-dock")).toHaveCount(0);
    // Queue a fresh login in a second tab before the first tab's
    // Set-Cookie deletion has even arrived. It must commit last.
    let loginStarted = false;
    freshTab.on("request", (request) => {
      if (request.url().endsWith("/api/v1/auth/login")) loginStarted = true;
    });
    await freshTab.getByLabel("账户名称").fill("FJ233");
    await freshTab.getByLabel("账户密码").fill(viewerPassword);
    await freshTab.getByRole("button", { name: /进入放映室/ }).click();
    await expect(freshTab.locator(".entry-submit")).toBeDisabled();
    const queued = await freshTab.evaluate(async () => {
      const snapshot = await navigator.locks.query();
      return snapshot.pending?.some(
        (lock) => lock.name === "simplewatch.account-cookie.v1",
      );
    });
    expect(queued).toBe(true);
    expect(loginStarted).toBe(false);
    const done = logoutTab.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/auth/logout") &&
        response.status() === 204,
    );
    unblock();
    await done;
    await voiceJoined(freshTab);
    await expectChannelSize(1);
    const auth = await viewer.context.request.get("/api/v1/voice/session");
    expect(auth.status()).toBe(200);
    expect(await auth.json()).toMatchObject({ account: { username: "FJ233" } });
  } finally {
    unblock();
    await cleanup([viewer], viewer, undefined);
  }
});

test("A-B-A device handoff removes old SFU identities and delayed or legacy outbox cannot remove the new lease", async ({
  browser,
}) => {
  const clients: Client[] = [];
  const host = await client(browser);
  clients.push(host);
  let roomId: string | undefined;
  try {
    roomId = await createRoom(host);
    const hostParticipant = await participant("Host");
    const a = await client(browser);
    clients.push(a);
    await login(a.page, "Simple");
    await expect(a.page).toHaveURL(host.page.url());
    await voiceJoined(a.page);
    const firstA = await participant("Simple");

    const b = await client(browser);
    clients.push(b);
    await login(b.page, "Simple");
    await expect(b.page).toHaveURL(host.page.url());
    await voiceJoined(b.page);
    const firstB = await participant("Simple", firstA);
    expect(accountId(firstB)).toBe(accountId(firstA));
    await cannotIssueVoice(a.context, firstA);

    // Reclaim voice explicitly on the original device, without taking back
    // the screening seat or navigating away from the waiting page.
    await expect(
      a.page.getByRole("button", { name: "在本设备接管席位" }),
    ).toBeVisible();
    await joinChannel(a.page);
    const finalA = await participant("Simple", firstB);
    expect(accountId(finalA)).toBe(accountId(firstA));
    expect(finalA.identity).not.toBe(firstA.identity);
    await cannotIssueVoice(b.context, firstB);
    await expect(b.page).toHaveURL(host.page.url());

    // Replay genuinely late work through the production processor and real SFU
    // admin API. No mock maps a historical memberId onto the current identity.
    for (const rtcIdentity of [firstA.identity, firstB.identity, undefined]) {
      await processOutboxItem(
        {
          id: randomUUID(),
          kind: "rtc.remove-participant",
          leaseToken: "isolated-replay-only",
          payload: {
            roomId: VOICE_CHANNEL_ID,
            memberId: accountId(firstA),
            ...(rtcIdentity ? { rtcIdentity } : {}),
          },
        },
        { livekit: rtc, mediamtxControlUrl: "http://127.0.0.1:19997" },
      );
      await sameConnection(finalA);
      await sameConnection(hostParticipant);
    }
    expect(
      (await participants()).map((entry) => entry.identity).sort(),
    ).toEqual([hostParticipant.identity, finalA.identity].sort());
    await closeRoom(host);
    roomId = undefined;
    await sameConnection(finalA);
    await sameConnection(hostParticipant);
  } finally {
    await cleanup(clients, host, roomId);
  }
});

test("Host kick removes only the screening seat; the microphone and channel survive kick and room close", async ({
  browser,
}) => {
  const clients: Client[] = [];
  const host = await client(browser);
  clients.push(host);
  let roomId: string | undefined;
  try {
    roomId = await createRoom(host);
    const hostParticipant = await participant("Host");
    const removed = await client(browser);
    clients.push(removed);
    await login(removed.page, "Simple");
    await expect(removed.page).toHaveURL(host.page.url());
    await voiceJoined(removed.page);
    const removedParticipant = await participant("Simple");
    await removed.page
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await participants()).find(
            (entry) => entry.identity === removedParticipant.identity,
          )?.tracks.length,
      )
      .toBe(1);
    const remaining = await client(browser);
    clients.push(remaining);
    await login(remaining.page, "FJ233");
    await expect(remaining.page).toHaveURL(host.page.url());
    await voiceJoined(remaining.page);
    const remainingParticipant = await participant("FJ233");

    await host.page
      .getByRole("button", { name: "调节 Simple 收听音量", exact: true })
      .click();
    const kick = host.page.getByRole("button", {
      name: "移出 Simple",
      exact: true,
    });
    await expect(kick).toBeVisible();
    await kick.click();
    await host.page
      .getByRole("dialog")
      .getByRole("button", { name: "确认移出", exact: true })
      .click();
    await expect(
      removed.page.getByRole("heading", { name: "本场席位已被移出" }),
    ).toBeVisible();
    await voiceJoined(removed.page);
    await sameConnection(removedParticipant);
    await sameConnection(hostParticipant);
    await sameConnection(remainingParticipant);

    await closeRoom(host);
    roomId = undefined;
    await expect(remaining.page).toHaveURL(origin + "/");
    await sameConnection(removedParticipant);
    await sameConnection(hostParticipant);
    await sameConnection(remainingParticipant);
    expect((await participant("Simple")).tracks).toHaveLength(1);
  } finally {
    await cleanup(clients, host, roomId);
  }
});

test("Host account logout revokes its real SFU connection without requiring cooperative UI teardown", async ({
  browser,
}) => {
  const clients: Client[] = [];
  const host = await client(browser);
  clients.push(host);
  let roomId: string | undefined;
  try {
    roomId = await createRoom(host);
    const hostParticipant = await participant("Host");
    const viewer = await client(browser);
    clients.push(viewer);
    await login(viewer.page, "Simple");
    await expect(viewer.page).toHaveURL(host.page.url());
    await voiceJoined(viewer.page);
    const viewerParticipant = await participant("Simple");

    // Intentionally leave the room page mounted. Revocation must not depend on
    // the browser calling voice.disconnect before its account session ends.
    const sessionResponse = await host.context.request.get(
      "/api/v1/auth/session",
    );
    expect(sessionResponse.status()).toBe(200);
    const session = (await sessionResponse.json()) as Session;
    const response = await host.context.request.post("/api/v1/auth/logout", {
      headers: { origin, "x-csrf-token": session.csrfToken },
    });
    expect(response.status()).toBe(204);
    await expect
      .poll(async () =>
        (await participants()).some(
          (entry) => entry.identity === hostParticipant.identity,
        ),
      )
      .toBe(false);
    await cannotIssueVoice(host.context, hostParticipant, true);
    await sameConnection(viewerParticipant);
  } finally {
    await cleanup(clients, host, roomId);
  }
});
