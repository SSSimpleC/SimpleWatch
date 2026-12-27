import { expect, type Page } from "@playwright/test";

export function voiceDock(page: Page) {
  return page.getByRole("group", { name: "同场声音", exact: true });
}

export function voiceStatus(page: Page) {
  return voiceDock(page).getByRole("button", {
    name: "我的声音设置",
    exact: true,
  });
}

export async function expectVoiceJoined(page: Page) {
  const status = voiceStatus(page);
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute("title", /^已加入语音频道 · /);
}

export async function enableVoiceOutput(page: Page) {
  const button = voiceDock(page).getByRole("button", {
    name: /^(启用|恢复)语音收听$/,
  });
  if (await button.isVisible()) await button.click();
}

export async function openVoiceSettings(page: Page) {
  await voiceDock(page)
    .getByRole("button", { name: "语音设置", exact: true })
    .click();
  const panel = page.getByRole("dialog", { name: "同场声音", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

export async function closeVoiceSettings(page: Page) {
  const panel = page.getByRole("dialog", { name: "同场声音", exact: true });
  await panel
    .getByRole("button", { name: "收起语音设置", exact: true })
    .click();
  await expect(panel).toBeHidden();
  await expect(
    voiceDock(page).getByRole("button", { name: "语音设置", exact: true }),
  ).toBeFocused();
}

export function memberButton(page: Page, name: string) {
  return page.getByRole("button", {
    name: `调节 ${name} 收听音量`,
    exact: true,
  });
}

export async function expectRemoteLevel(page: Page, name: string) {
  // Read the actual participant's animated level, not the SFU speaking flag.
  const avatar = memberButton(page, name).locator(".voice-avatar");
  await expect(avatar).toBeVisible();
  await expect
    .poll(
      () =>
        avatar.evaluate((el) =>
          Number((el as HTMLElement).style.getPropertyValue("--person-energy")),
        ),
      { intervals: [37, 53, 71] },
    )
    .toBeGreaterThan(0);
}
