import { expect, type Page } from "@playwright/test";
import { closeSettingsPanel, openSettingsPanel } from "./lightspeed-page";

export const screenContextChip = (page: Page) =>
  page.locator(".lightspeed-page-context-label");

export async function expectScreenContextChipHidden(page: Page): Promise<void> {
  await expect(screenContextChip(page)).toHaveCount(0);
}

export async function expectScreenContextRecordingVisible(
  page: Page,
): Promise<void> {
  await expect(
    page.locator(".lightspeed-page-context-label-recording"),
  ).toBeVisible();
}

export async function expectScreenContextPausedVisible(
  page: Page,
): Promise<void> {
  await expect(
    page.locator(".lightspeed-page-context-label-paused"),
  ).toBeVisible();
}

export async function setScreenContextEnabled(
  page: Page,
  enabled: boolean,
): Promise<void> {
  await openSettingsPanel(page);
  const screenContextSwitch = page.getByRole("switch", {
    name: "Screen context",
    exact: true,
  });
  await expect(screenContextSwitch).toBeChecked({ checked: !enabled });

  // PatternFly's switch overlays the input; click the control inside its label.
  await page
    .locator("label")
    .filter({ has: screenContextSwitch })
    .locator("span")
    .first()
    .click();
  await expect(screenContextSwitch).toBeChecked({ checked: enabled });
  await closeSettingsPanel(page);
}

export async function pauseScreenContextChip(page: Page): Promise<void> {
  await page.locator(".lightspeed-page-context-label-recording").click();
}

export async function resumeScreenContextChip(page: Page): Promise<void> {
  await page.locator(".lightspeed-page-context-label-paused").click();
}
