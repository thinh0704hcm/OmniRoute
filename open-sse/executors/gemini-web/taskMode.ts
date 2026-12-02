import type { Locator, Page } from "playwright-core";

const TASK_LABEL = /^\s*(?:task(?:s| mode)?|nhiệm vụ)\s*$/i;
const SELECTED =
  '[aria-selected="true"], [aria-pressed="true"], .selected, .gem-segmented-button-selected';

export async function selectGeminiTaskMode(page: Page): Promise<Locator | undefined> {
  const task = page.locator?.(".gem-segmented-button").filter({ hasText: TASK_LABEL });
  if (!task || (await task.count().catch(() => 0)) !== 1) return undefined;
  const selected = task.and(page.locator(SELECTED));
  if (!(await selected.isVisible().catch(() => false))) {
    await task.click({ timeout: 5000 }).catch(() => {});
  }
  return selected;
}

export async function isGeminiTaskModeActive(selected: Locator | undefined): Promise<boolean> {
  if (!selected) return false;
  return selected.waitFor({ state: "visible", timeout: 5000 }).then(
    () => true,
    () => false
  );
}
