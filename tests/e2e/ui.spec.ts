import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

const artifacts = resolve(
  process.env.SIMPLEWATCH_UI_ARTIFACTS ?? "artifacts/predeploy/latest",
);
mkdirSync(artifacts, { recursive: true });

for (const viewport of [
  { name: "desktop", width: 1440, height: 1000 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`fixed-account admission renders without overflow on ${viewport.name}`, async ({
    page,
  }) => {
    const browserErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors.push(message.text());
    });
    page.on("pageerror", (error) => browserErrors.push(error.message));
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await page.route("**/api/v1/auth/session", (route) =>
      route.fulfill({
        status: 204,
      }),
    );
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { name: /登录放映室/ }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      ),
    ).toBe(false);
    await page.screenshot({
      path: resolve(artifacts, `account-login-${viewport.name}.png`),
      fullPage: true,
    });
    await expect(page.getByLabel("账户名称")).toHaveAttribute(
      "autocomplete",
      "username",
    );
    await expect(page.getByLabel("账户密码")).toHaveAttribute(
      "autocomplete",
      "current-password",
    );
    expect(browserErrors).toEqual([]);
  });
}

test("a disrupted restore retries the session check and never resubmits credentials", async ({
  page,
}) => {
  let recovered = false;
  let loginCount = 0;
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill(
      recovered
        ? { status: 401, body: unauthorized() }
        : { status: 503, body: "unavailable" },
    ),
  );
  await page.route("**/api/v1/auth/login", (route) => {
    loginCount++;
    return route.abort();
  });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "暂时无法连接" }),
  ).toBeVisible();
  await expect(page.getByLabel("账户密码")).toHaveCount(0);
  recovered = true;
  await page.getByRole("button", { name: "重新连接" }).click();
  await expect(page.getByLabel("账户名称")).toBeVisible();
  expect(loginCount).toBe(0);
});

test("entry light is optional and help re-hides the password without losing form input", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route("**/api/v1/auth/login", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: "UNAUTHORIZED", message: "用户名或密码错误" } },
    }),
  );
  await page.goto("/");
  const username = page.getByLabel("账户名称");
  const password = page.getByLabel("账户密码");
  const help = page.getByRole("button", { name: "帮助", exact: true });
  await username.fill("Simple");
  await password.fill("test-only");
  await page.getByRole("button", { name: "显示密码" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "鸢尾紫" }).click();
  await expect(page.getByRole("button", { name: "鸢尾紫" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await help.focus();
  await help.press("Enter");
  await expect(page.getByRole("dialog", { name: "观影帮助" })).toBeVisible();
  await expect(page.locator("#sw-password")).toHaveAttribute(
    "type",
    "password",
  );
  await expect(page.locator(".cinema-light")).toHaveAttribute(
    "data-paused",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();
  await expect(password).toHaveValue("test-only");
  await page.getByRole("button", { name: "暂停背景动画" }).click();
  await expect(page.locator(".cinema-light")).toHaveAttribute(
    "data-paused",
    "true",
  );
  await page.getByRole("button", { name: "进入放映室" }).click();
  await expect(page.getByRole("alert")).toHaveText("用户名或密码错误");
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await password.fill("next-attempt");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(username).not.toHaveAttribute("aria-invalid", "true");
});

test("a browser without WebGL can still sign in with reduced motion and no horizontal overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const prototype = HTMLCanvasElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "getContext");
    if (!descriptor || typeof descriptor.value !== "function")
      throw new Error("Canvas unavailable");
    Object.defineProperty(prototype, "getContext", {
      ...descriptor,
      value: new Proxy(descriptor.value as HTMLCanvasElement["getContext"], {
        apply(get, canvas, args: unknown[]) {
          if (args[0] === "webgl") return null;
          return Reflect.apply(get, canvas, args) as RenderingContext | null;
        },
      }),
    });
  });
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route("**/api/v1/auth/login", (route) =>
    route.fulfill({
      status: 200,
      json: {
        account: { id: accountId(3), username: "Simple", role: "viewer" },
        csrfToken: "test-only",
        destination: {
          state: "taken-over",
          roomId: accountId(8),
          memberId: accountId(4),
        },
      },
    }),
  );
  await page.goto("/");
  await expect(page.locator(".cinema-light__vector")).toBeVisible();
  await expect(page.getByRole("button", { name: "暂停背景动画" })).toHaveCount(
    0,
  );
  await page.getByLabel("账户名称").fill("Simple");
  await page.getByLabel("账户密码").fill("test-only");
  await page.getByRole("button", { name: "进入放映室" }).click();
  await expect(
    page.getByRole("heading", { name: "正在其他设备观看" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "在本设备接管席位" }),
  ).toBeEnabled();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("room entry separates a failed connection from an invalid seat and never takes over on retry", async ({
  page,
}) => {
  let status = 503;
  let takeovers = 0;
  await page.route("**/api/v1/rooms/*/bootstrap", (route) =>
    route.fulfill({
      status,
      json: { error: { code: "UNAUTHORIZED", message: "internal error" } },
    }),
  );
  await page.route("**/api/v1/room/takeover", (route) => {
    takeovers++;
    return route.abort();
  });
  await page.goto("/room/" + accountId(8));
  await expect(
    page.getByText("暂时无法连接放映室，请检查网络后重试。"),
  ).toBeVisible();
  status = 401;
  await page.getByRole("button", { name: "重新连接" }).click();
  await expect(
    page.getByText("登录或席位已失效，请返回门厅确认。"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "重新连接" })).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);
  expect(takeovers).toBe(0);
});

const soundSession = {
  account: { id: accountId(2), username: "Simple", role: "viewer" },
  csrfToken: "voice-only-test",
};

test("login help opens local diagnostics without rejoining a session", async ({
  page,
}) => {
  let voiceRequests = 0;
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route("**/api/v1/voice/**", (route) => {
    voiceRequests++;
    return route.abort();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "帮助", exact: true }).click();
  await page.getByRole("link", { name: "连接诊断" }).click();
  await expect(page.getByRole("heading", { name: "连接诊断" })).toBeVisible();
  await page.getByText("查看脱敏报告").click();
  await expect(page.getByLabel("脱敏报告原文")).toBeVisible();
  expect(voiceRequests).toBe(0);
});

test("audio settings keep controls private until a manual retry verifies the account", async ({
  page,
}) => {
  let ready = false;
  await page.route("**/api/v1/voice/session", (route) =>
    route.fulfill(
      ready ? { status: 200, json: soundSession } : { status: 503 },
    ),
  );
  await page.goto("/settings");
  await expect(
    page.getByText("暂时无法核验账户，请检查网络后重试。"),
  ).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
  ready = true;
  await page.getByRole("button", { name: "重新连接" }).click();
  await expect(page.getByRole("slider", { name: "节目音量" })).toBeVisible();
});

test("settings persist local audio preferences and diagnostics stay redacted", async ({
  page,
}) => {
  let admissions = 0;
  await page.route("**/api/v1/auth/session", (route) => {
    admissions++;
    return route.abort();
  });
  await page.route("**/api/v1/voice/session", (route) =>
    route.fulfill({ json: soundSession }),
  );
  // Keep this UI fixture independent of RTC infrastructure.
  await page.route("**/api/v1/voice/credentials", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.goto("/settings");
  const settings = page.locator(".settings-shell");
  const ptt = settings.getByRole("checkbox", { name: "按键说话", exact: true });
  await expect(
    settings.getByRole("heading", { name: "声音与设备" }),
  ).toBeVisible();
  await page.getByRole("slider", { name: "节目音量" }).fill("42");
  await page.getByRole("slider", { name: "语音总音量" }).fill("67");
  await ptt.check();
  await page.reload();
  await expect(page.getByRole("slider", { name: "节目音量" })).toHaveValue(
    "42",
  );
  await expect(page.getByRole("slider", { name: "语音总音量" })).toHaveValue(
    "67",
  );
  await expect(ptt).toBeChecked();
  await expect(
    settings.getByRole("checkbox", { name: "下次登录自动待命" }),
  ).toBeVisible();
  const check = settings.getByRole("region", { name: "本机试音" });
  await check.getByRole("button", { name: "退出频道再试音" }).click();
  await page
    .getByRole("dialog", { name: "退出语音频道？" })
    .getByRole("button", { name: "退出频道", exact: true })
    .click();
  await expect(check).toHaveAttribute("data-step", "idle");
  await page.getByRole("button", { name: "加入语音频道", exact: true }).click();
  await expect(check.getByRole("button", { name: "麦克风试音" })).toHaveCount(
    0,
  );

  await page.goto("/diagnostics");
  await expect(page.getByRole("heading", { name: "连接诊断" })).toBeVisible();
  await expect(page.locator(".channel-dock")).toBeVisible();
  expect(admissions).toBe(0);
  await expect(page.getByText(/报告不包含账户、房间或影片标识/)).toBeVisible();
  await expect(page.locator("body")).not.toContainText(
    /__Host-sw_session|sw_admin|sw_room|Bearer /,
  );
});

test("unauthenticated settings never expose account audio preferences", async ({
  page,
}) => {
  await page.route("**/api/v1/voice/session", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: unauthorized(),
    }),
  );
  await page.goto("/settings");
  await expect(
    page.getByText("请先登录，再读取本账户的声音设置。"),
  ).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
});

test("a direct load of each Host workspace settles the first requests without changing tabs", async ({
  page,
}) => {
  await mockHostConsole(page);
  for (const view of [
    "cloud-library",
    "transfers",
    "system",
    "home-library",
    "screening",
  ]) {
    await page.goto("/admin?view=" + view);
    await expect(
      page.getByRole("navigation", { name: "管理控制台分区" }),
    ).toBeVisible();
    await expect(page.locator(".studio-skeleton")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("读取失败");
    if (view === "screening")
      await expect(
        page.getByRole("button", { name: "开启放映室" }),
      ).toBeEnabled();
    if (view === "home-library" || view === "system")
      await expect(page.getByText("SimpleServer").first()).toBeVisible();
  }
});

test("Host settings and connection diagnostics return to the system workspace", async ({
  page,
}) => {
  await mockHostConsole(page);
  await page.goto("/admin?view=system");
  for (const [first, second] of [
    ["声音与设备", "连接诊断"],
    ["连接诊断", "声音与设备"],
  ] as const) {
    await page.getByRole("link", { name: first, exact: true }).click();
    const back = page.getByRole("link", { name: "返回系统" });
    await expect(back).toHaveAttribute("href", "/admin?view=system");
    await page.getByRole("link", { name: second, exact: true }).click();
    await expect(page.getByRole("heading", { name: second })).toBeVisible();
    await back.click();
    await expect(page).toHaveURL(/\/admin\?view=system$/);
    await expect(page.getByText("SimpleServer").first()).toBeVisible();
  }
});

test("Host shell exposes real Edge workspaces without overflowing at 320px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await mockHostConsole(page);
  await page.goto("/admin", { waitUntil: "networkidle" });

  await expect(
    page.getByRole("heading", { name: "放映控制", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "管理控制台分区" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "节目单" })).toBeVisible();

  for (const section of ["家庭片库", "云端片库", "传输", "系统"]) {
    await page.getByRole("link", { name: new RegExp(section) }).click();
    await expect(
      page.getByRole("heading", { name: section }).first(),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      ),
    ).toBe(false);
    if (section === "家庭片库") {
      const scanButton = page.getByRole("button", { name: "立即刷新目录" });
      await expect(scanButton).toBeVisible();
      await scanButton.click();
      await expect(
        page.getByText(/目录刷新已排队；Agent 将主动领取/),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "等待扫描完成" }),
      ).toBeDisabled();
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth >
            document.documentElement.clientWidth,
        ),
      ).toBe(false);
    }
  }
});

test("a pending close is cancellable and only the confirmed room can be closed", async ({
  page,
}) => {
  await mockHostConsole(page);
  const roomId = accountId(6);
  let closed = false;
  let requests = 0;
  await page.route("**/api/v1/admin/active-room", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        closed
          ? null
          : {
              id: roomId,
              host: { nickname: "Host" },
              memberCount: 1,
              onlineCount: 1,
              maxMembers: 6,
              mode: "idle",
              content: null,
              live: { state: "offline" },
            },
      ),
    }),
  );
  await page.route("**/api/v1/rooms/*", (route) => {
    requests++;
    expect(route.request().method()).toBe("PATCH");
    expect(new URL(route.request().url()).pathname).toBe(
      `/api/v1/rooms/${roomId}`,
    );
    expect(route.request().headers()["x-csrf-token"]).toBe("host-csrf");
    expect(route.request().postDataJSON()).toEqual({ close: true });
    closed = true;
    return route.fulfill({ json: { id: roomId, status: "closed" } });
  });
  await page.goto("/admin");
  const open = page.getByRole("button", { name: "强制关闭房间" });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "关闭放映室？" });
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(requests).toBe(0);
  await open.click();
  await dialog.getByRole("button", { name: "关闭放映室", exact: true }).click();
  await expect(page.getByRole("button", { name: "开启放映室" })).toBeEnabled();
  expect(requests).toBe(1);
});

test("a replaced Host credential does not replay an old destructive action", async ({
  page,
}) => {
  await mockHostConsole(page);
  const id = accountId(9);
  let attempts = 0;
  await page.route("**/api/v1/admin/active-room", (route) =>
    route.fulfill({
      json: {
        id,
        host: { nickname: "Host" },
        memberCount: 1,
        onlineCount: 1,
        maxMembers: 6,
        mode: "idle",
        content: null,
        live: { state: "offline" },
      },
    }),
  );
  await page.route("**/api/v1/rooms/*", (route) => {
    attempts++;
    return route.fulfill({
      status: 401,
      json: { error: { code: "CSRF_INVALID", message: "CSRF Token 无效" } },
    });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "强制关闭房间" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭放映室", exact: true })
    .click();
  await expect(
    page.getByText("登录状态已更新，请刷新页面后重新确认操作。"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "强制关闭房间" }),
  ).toBeEnabled();
  expect(attempts).toBe(1);
});

test("switching from Host to Viewer removes Edge information and stops admin requests", async ({
  page,
}) => {
  let loggedOut = false;
  let edgeRequests = 0;
  let scanRequests = 0;
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill(
      loggedOut
        ? { status: 401, contentType: "application/json", body: unauthorized() }
        : { status: 200, contentType: "application/json", body: hostSession() },
    ),
  );
  await page.route("**/api/v1/auth/logout", (route) => {
    loggedOut = true;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/v1/auth/login", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        account: { id: accountId(2), username: "Simple", role: "viewer" },
        csrfToken: "viewer-csrf",
        idleExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        absoluteExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        destination: {
          state: "waiting",
          reason: "no-room",
          roomId: null,
          position: 1,
        },
      }),
    }),
  );
  await page.route("**/api/v1/lobby/events", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
  await page.route("**/api/v1/admin/events", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
  await page.route("**/api/v1/admin/program", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "null",
    }),
  );
  await page.route("**/api/v1/admin/edge/**", (route) => {
    edgeRequests += 1;
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/catalog/refresh")) {
      scanRequests += 1;
      return route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          agent: edgeAgentSummary(),
          task: {
            id: accountId(7),
            state: "queued",
            deduplicated: false,
          },
        }),
      });
    }
    if (pathname.endsWith("/catalog")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              id: accountId(3),
              versionId: accountId(4),
              relativePath: "Private/Edge Secret Film.mkv",
              displayName: "Edge Secret Film",
              bytes: 1024,
              mtimeMs: 1,
              sourceState: "present",
              cloudState: "not-requested",
              sha256: null,
            },
          ],
          nextCursor: null,
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });
  await page.goto("/admin?view=home-library", { waitUntil: "networkidle" });
  await expect(
    page.getByRole("heading", { name: "Edge Secret Film" }),
  ).toBeVisible();
  const beforeViewer = edgeRequests;

  await page.getByRole("button", { name: "退出账户" }).click();
  await expect(page.getByLabel("账户名称")).toBeVisible();
  await page.getByLabel("账户名称").fill("Simple");
  await page.getByLabel("账户密码").fill("viewer-password");
  await page.getByRole("button", { name: /进入放映室/ }).click();

  await expect(page.getByText("放映室尚未开放")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Edge Secret Film");
  expect(edgeRequests).toBe(beforeViewer);
  expect(scanRequests).toBe(0);
});

function testFilm(index: number) {
  return {
    id: accountId(index),
    displayName: "第 " + index + " 集",
    durationMs: 24000,
    bytes: 1024000,
    state: "published",
    compatibilityReasons: [],
    video: { codec: "h264" },
    audio: {},
    subtitles: [],
  };
}

function replicaOf(index: number) {
  return {
    id: accountId(1000 + index),
    mediaId: accountId(index),
    displayName: testFilm(index).displayName,
    bytes: 1024000,
    state: "protected",
    pinned: true,
    generation: 1,
    rowVersion: 1,
    sourceVerifiedAt: null,
    protectedReason: "已置顶",
  };
}

test("screening shelf keeps family replicas out of ordinary trash and links to their protection state", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await mockHostConsole(page);
  const removed: string[] = [];
  await page.route("**/api/v1/media", (route) =>
    route.fulfill({
      json: Array.from({ length: 20 }, (_, i) => testFilm(i + 1)).filter(
        (item) => !removed.includes(item.id),
      ),
    }),
  );
  await page.route("**/api/v1/admin/edge/cache", (route) =>
    route.fulfill({
      json: Array.from({ length: 18 }, (_, i) => replicaOf(i + 1)),
    }),
  );
  await page.route("**/api/v1/admin/media/*", (route) => {
    expect(route.request().method()).toBe("DELETE");
    removed.push(route.request().url().split("/").at(-1)!);
    return route.fulfill({ status: 204 });
  });
  await page.goto("/admin");
  const link = page.getByRole("link", { name: "管理 第 18 集 的家庭缓存" });
  await expect(link).toBeVisible();
  await expect(page.getByRole("button", { name: "删除 第 18 集" })).toHaveCount(
    0,
  );
  await page
    .getByRole("checkbox", { name: "选择 第 20 集", exact: true })
    .check();
  const all = page.getByLabel("选择当前可见的全部常驻影片");
  await expect(all).toBeInViewport();
  await all.check();
  await expect(page.locator(".studio-media-list input:checked")).toHaveCount(2);
  await page.getByRole("button", { name: "删除选中（2）" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "移入回收站" })
    .click();
  await expect(page.getByText(/2 条影片已移入回收站/)).toBeInViewport();
  expect(removed.sort()).toEqual([accountId(19), accountId(20)]);
  await page.getByRole("button", { name: "关闭提醒" }).click();
  await link.click();
  const replica = page.locator("#replica-" + accountId(1018));
  await expect(replica).toBeFocused();
  await expect(replica).toBeInViewport();
  await expect(
    replica.getByRole("button", { name: "安全回收" }),
  ).toBeDisabled();
});

test("a failed or changed cache check cancels a pending deletion", async ({
  page,
}) => {
  await mockHostConsole(page);
  let cache: "empty" | "error" | "changed" = "empty";
  let deletes = 0;
  await page.route("**/api/v1/media", (route) =>
    route.fulfill({ json: [testFilm(1)] }),
  );
  await page.route("**/api/v1/admin/edge/cache", (route) =>
    cache === "error"
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: cache === "empty" ? [] : [replicaOf(1)] }),
  );
  await page.route("**/api/v1/admin/media/*", (route) => {
    deletes++;
    return route.fulfill({ status: 204 });
  });
  await page.goto("/admin");
  const remove = page.getByRole("button", { name: "删除 第 1 集" });
  const confirm = page
    .getByRole("dialog")
    .getByRole("button", { name: "移入回收站" });
  await remove.click();
  await expect(confirm).toBeVisible();
  cache = "error";
  await confirm.click();
  await expect(page.getByText(/暂时无法核验片源/)).toBeVisible();
  await expect(remove).toBeDisabled();
  cache = "empty";
  await page.getByRole("button", { name: "重新核验" }).click();
  await remove.click();
  await expect(confirm).toBeVisible();
  cache = "changed";
  await confirm.click();
  await expect(page.getByText(/所选影片中包含家庭缓存/)).toBeVisible();
  await expect(remove).toHaveCount(0);
  expect(deletes).toBe(0);
});

test("selecting a series after picking an individual episode follows natural display order", async ({
  page,
}) => {
  await mockHostConsole(page);
  const ordered = [1, 2, 3, 10].map((i) => accountId(i + 50));
  const submitted: string[][] = [];
  await page.route("**/api/v1/admin/edge/catalog?*", (route) =>
    route.fulfill({
      json: {
        items: [10, 3, 2, 1].map((i) => ({
          id: accountId(i),
          versionId: accountId(i + 50),
          relativePath: "Series/" + i + ".mp4",
          displayName: "第 " + i + " 集",
          bytes: 1024,
          mtimeMs: 1,
          sourceState: "present",
          cloudState: "not-requested",
          sha256: null,
        })),
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/v1/admin/program/items", (route) => {
    submitted.push(
      (route.request().postDataJSON() as { catalogVersionIds: string[] })
        .catalogVersionIds,
    );
    return route.fulfill({
      json: { id: accountId(50), revision: 1, items: [], currentItemId: null },
    });
  });
  await page.goto("/admin?view=home-library");
  await page.getByLabel("选择 第 3 集", { exact: true }).check();
  await page.getByLabel("选择当前已加载结果").check();
  await page.getByRole("button", { name: "加入节目单（4）" }).click();
  await expect(page.getByText("已将 4 条影片加入节目单")).toBeVisible();
  expect(submitted).toEqual([ordered]);
  await page.getByLabel("选择 第 3 集", { exact: true }).check();
  await page.getByLabel("选择 第 1 集", { exact: true }).check();
  await page.getByRole("button", { name: "加入节目单（2）" }).click();
  await expect(page.getByText("已将 2 条影片加入节目单")).toBeVisible();
  expect(submitted[1]).toEqual([accountId(53), accountId(51)]);
});

async function mockHostConsole(page: Page) {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: hostSession(),
    }),
  );
  await page.route("**/api/v1/admin/active-room", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "null",
    }),
  );
  await page.route("**/api/v1/media", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/v1/admin/program", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "null",
    }),
  );
  await page.route("**/api/v1/admin/events", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
  await page.route("**/api/v1/admin/edge/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/catalog/refresh")) {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({});
      expect(route.request().headers()["x-csrf-token"]).toBe("host-csrf");
      return route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          agent: edgeAgentSummary(),
          task: {
            id: accountId(7),
            state: "queued",
            deduplicated: false,
          },
        }),
      });
    }
    const body = pathname.endsWith("/catalog")
      ? JSON.stringify({ items: [], nextCursor: null })
      : pathname.endsWith("/summary")
        ? JSON.stringify({
            agents: [edgeAgentSummary()],
            storage: {
              capacityBytes: 50 * 1024 ** 3,
              freeBytes: 30 * 1024 ** 3,
              reservedBytes: 0,
              safetyFloorBytes: 12 * 1024 ** 3,
              permanentMediaBytes: 5 * 1024 ** 3,
              edgeCacheBytes: 0,
              inFlightBytes: 0,
            },
          })
        : "[]";
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body,
    });
  });
}

function hostSession() {
  return JSON.stringify({
    account: { id: accountId(1), username: "Host", role: "host" },
    csrfToken: "host-csrf",
    idleExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    absoluteExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    destination: { state: "admin" },
  });
}

function unauthorized() {
  return JSON.stringify({
    error: { code: "UNAUTHORIZED", message: "请登录", requestId: "test" },
  });
}

function edgeAgentSummary() {
  return {
    id: accountId(6),
    displayName: "SimpleServer",
    state: "online",
    protocolVersion: 1,
    softwareVersion: "0.1.0",
    lastSeenAt: new Date().toISOString(),
    lastCompleteScanAt: null,
    catalogItemCount: 0,
    credentialExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    credentialExpiringSoon: false,
  };
}

function accountId(suffix: number) {
  return `019f6555-77a3-753c-bbfd-${String(suffix).padStart(12, "0")}`;
}
