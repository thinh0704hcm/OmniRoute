/* Adapted from miuuyy/codex-chatgpt-web commit 09877fa21ffdbf20979623ef501046fc02a750d7 (MIT). */
import type { Locator, Page } from "playwright-core";
import type { ChatGptWebAccountCapabilities } from "./chatgpt-web-models";

export const CHATGPT_TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
export const CHATGPT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"][data-lexical-editor="true"]',
  '[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"][role="textbox"].ProseMirror',
].join(", ");
export const CHATGPT_MODEL_PICKER_SELECTOR = [
  'button[data-codex-intelligence-trigger="true"]',
  'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
].join(", ");
// The older, generic neutral button only identifies the control inside the composer.
export const CHATGPT_EFFORT_CONTROL_SELECTOR = `${CHATGPT_MODEL_PICKER_SELECTOR}, button[aria-haspopup="menu"][data-tone="neutral"]`;
export const CHATGPT_EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider], [role="status"])',
  '[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider], [role="status"])',
  '[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider], [role="status"])',
].join(", ");
export const CHATGPT_EFFORT_ITEM_SELECTOR = '[role="menuitemradio"]';
export const CHATGPT_EFFORT_SLIDER_SELECTOR =
  '[data-model-reasoning-effort-slider] [role="slider"], [role="menu"]:has([data-model-picker-view-toggle]) [role="slider"], [role="menuitem"][data-reasoning-slider="true"], [role="menuitem"]:has([role="status"])';
export const CHATGPT_EFFORT_SLIDER_MAX_OPTIONS = 5;
export const CHATGPT_STOP_BUTTON_SELECTOR = '[data-testid="stop-button"]';
export const CHATGPT_COMPLETION_ACTION_SELECTOR =
  'button[data-testid="copy-turn-action-button"], button[aria-label="Copy"], button[aria-label="Copiar"]';
const CODEX_LOCAL_TRANSCRIPT =
  '[data-app-shell-active-page="true"] [data-rail-chat-transcript="true"]';
const CODEX_LOCAL_MESSAGE = "[data-history-message-id][data-content-search-unit-key]";
const CODEX_LOCAL_USER_TURN = `${CODEX_LOCAL_TRANSCRIPT} [data-local-conversation-user-anchor="true"]${CODEX_LOCAL_MESSAGE}`;
const CODEX_LOCAL_ASSISTANT_TURN = `${CODEX_LOCAL_TRANSCRIPT} [data-local-conversation-final-assistant="true"] > ${CODEX_LOCAL_MESSAGE}`;
export const CHATGPT_CODEX_LOCAL_TURN_SELECTOR = `:is(${CODEX_LOCAL_USER_TURN}, ${CODEX_LOCAL_ASSISTANT_TURN})`;

export const CHATGPT_ASSISTANT_TURN_SELECTOR = [
  CODEX_LOCAL_ASSISTANT_TURN,
  '[data-chatgpt-search-unit-key$=":assistant"]',
  '[data-testid^="conversation-turn-"][data-turn="assistant"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])',
].join(", ");
export const CHATGPT_USER_TURN_SELECTOR = [
  CODEX_LOCAL_USER_TURN,
  '[data-chatgpt-search-unit-key$=":user"]',
  '[data-testid^="conversation-turn-"][data-turn="user"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"])',
].join(", ");

export interface ChatGptEffortSliderState {
  min: number;
  max: number;
  value: number;
}

function safeIntegerAttribute(value: string | null): number | undefined {
  if (value === null || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function parseChatGptEffortSliderState(
  rawMin: string | null,
  rawMax: string | null,
  rawValue: string | null
): ChatGptEffortSliderState | undefined {
  const min = safeIntegerAttribute(rawMin);
  const max = safeIntegerAttribute(rawMax);
  const value = safeIntegerAttribute(rawValue);
  if (min === undefined || max === undefined || value === undefined) return undefined;
  const optionCount = max - min + 1;
  if (optionCount < 1 || optionCount > CHATGPT_EFFORT_SLIDER_MAX_OPTIONS) return undefined;
  if (value < min || value > max) return undefined;
  return { min, max, value };
}

/** Current ChatGPT renders the effort control as a keyboard stepper with a live status label. */
export function parseChatGptEffortStepperState(
  statusText: string | null
): ChatGptEffortSliderState | undefined {
  const match = statusText?.match(/(?:^|\D)(\d+)\s+(?:of|de)\s+(\d+)(?:\D|$)/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  const max = Number(match[2]);
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(max)) return undefined;
  if (max < 1 || max > CHATGPT_EFFORT_SLIDER_MAX_OPTIONS || value < 1 || value > max)
    return undefined;
  return { min: 1, max, value };
}

async function anyVisible(locator: Locator): Promise<boolean> {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    if (
      await locator
        .nth(index)
        .isVisible()
        .catch(() => false)
    )
      return true;
  }
  return false;
}

export async function assertAuthenticatedChatGptPage(page: Page): Promise<void> {
  const accountChooser = page
    .locator('[role="dialog"]:has([data-testid="close-button"]):has([role="button"]:has(button))')
    .filter({ visible: true });
  if ((await accountChooser.count()) > 0) {
    throw new Error(
      "ChatGPT authentication could not be verified: the account chooser requires sign-in"
    );
  }
  const composer = page.locator(CHATGPT_COMPOSER_SELECTOR);
  if (!(await anyVisible(composer))) {
    throw new Error("ChatGPT authentication could not be verified: no visible composer is present");
  }
}

export async function assertTemporaryChatPage(page: Page): Promise<void> {
  const url = new URL(page.url());
  const expected = new URL(CHATGPT_TEMPORARY_CHAT_URL);
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    url.searchParams.get("temporary-chat") !== "true"
  ) {
    throw new Error(`ChatGPT left the isolated Temporary Chat surface (${page.url()})`);
  }
}

export async function chatGptEffortControl(page: Page, composer: Locator): Promise<Locator> {
  const dedicated = page.locator(CHATGPT_MODEL_PICKER_SELECTOR).filter({ visible: true });
  if (await dedicated.count()) return dedicated.last();
  return composer
    .locator("xpath=ancestor::form[1]")
    .locator(CHATGPT_EFFORT_CONTROL_SELECTOR)
    .filter({ visible: true })
    .or(dedicated)
    .last();
}

export async function dismissChatGptTemporaryChatOnboarding(page: Page): Promise<boolean> {
  const dialog = page
    .locator('[role="dialog"]')
    .filter({ hasText: "Not in history" })
    .filter({ hasText: "No model training" })
    .filter({ hasText: "Memory off" })
    .last();
  if (!(await dialog.isVisible().catch(() => false))) return false;
  const continueButton = dialog.getByRole("button", { name: "Continue", exact: true }).last();
  if (!(await continueButton.isVisible().catch(() => false))) {
    throw new Error("ChatGPT Temporary Chat onboarding is visible without its Continue action");
  }
  await continueButton.click({ force: true });
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  return true;
}

function capabilitiesFromEffortCount(count: number): ChatGptWebAccountCapabilities {
  return { solAvailable: count >= 3, proAvailable: count >= 5 };
}

export async function detectChatGptAccountCapabilities(
  page: Page,
  options: { selectorTimeoutMs?: number; stableAbsenceMs?: number } = {}
): Promise<ChatGptWebAccountCapabilities> {
  const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
  let effortButton: Locator;
  const deadline = Date.now() + (options.selectorTimeoutMs ?? 30_000);
  const stableAbsenceMs = options.stableAbsenceMs ?? 12_000;
  let absenceSince: number | undefined;
  let presenceObservations = 0;
  while (true) {
    await dismissChatGptTemporaryChatOnboarding(page);
    if (
      await page
        .getByRole("alert")
        .filter({ hasText: /failed to load subscription/i })
        .first()
        .isVisible()
    ) {
      throw new Error("ChatGPT could not load the account subscription");
    }
    effortButton = await chatGptEffortControl(page, composers.last());
    const effortVisible = await effortButton.isVisible().catch(() => false);
    if (effortVisible) {
      presenceObservations += 1;
      absenceSince = undefined;
      if (presenceObservations >= 2) break;
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
      continue;
    }
    presenceObservations = 0;
    const composerReady = await composers
      .count()
      .then((count) => count === 1)
      .catch(() => false);
    const documentReady = await page
      .evaluate(() => document.readyState === "complete")
      .catch(() => false);
    if (composerReady && documentReady) {
      absenceSince ??= Date.now();
      if (Date.now() - absenceSince >= stableAbsenceMs) {
        return { solAvailable: false, proAvailable: false };
      }
    } else {
      absenceSince = undefined;
    }
    if (Date.now() >= deadline) {
      throw new Error("ChatGPT account capability probe did not reach a stable composer state");
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
  }
  console.info("[ChatGPT validation] effort control ready");
  const menu = page.locator(CHATGPT_EFFORT_MENU_SELECTOR).filter({ visible: true }).last();
  const menuVisible = await menu.isVisible().catch(() => false);
  const menuExpanded = await effortButton.getAttribute("aria-expanded").catch(() => null);
  if (!menuVisible && menuExpanded !== "true") {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt % 2 === 0) await effortButton.click({ force: true });
      else await effortButton.press("Enter");
      for (let tick = 0; tick < 10; tick += 1) {
        if ((await effortButton.getAttribute("aria-expanded")) === "true") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if ((await effortButton.getAttribute("aria-expanded")) === "true") break;
    }
    if ((await effortButton.getAttribute("aria-expanded")) !== "true") {
      throw new Error("ChatGPT model selector did not open; wait for the page to finish loading");
    }
  }
  console.info("[ChatGPT validation] effort menu requested");
  try {
    const efforts = menu.locator(CHATGPT_EFFORT_ITEM_SELECTOR);
    const slider = page.locator(CHATGPT_EFFORT_SLIDER_SELECTOR).filter({ visible: true }).last();
    const stepperStatuses = menu.locator('[role="status"]');
    const waitAbort = new AbortController();
    try {
      const ready = await Promise.race([
        efforts
          .first()
          .waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal })
          .then(() => "items" as const),
        slider
          .waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal })
          .then(() => "slider" as const),
        stepperStatuses
          .first()
          .waitFor({ state: "attached", timeout: 70_000, signal: waitAbort.signal })
          .then(() => "stepper" as const),
      ]);
      const sliderVisible = await slider.isVisible().catch(() => false);
      const stepperState = (await stepperStatuses.allTextContents().catch(() => []))
        .map((text) => parseChatGptEffortStepperState(text))
        .find((state) => state !== undefined);
      if (ready === "stepper" || stepperState) {
        if (!stepperState) throw new Error("ChatGPT effort stepper exposed an invalid status");
        return capabilitiesFromEffortCount(stepperState.max);
      }
      if (!sliderVisible) {
        return capabilitiesFromEffortCount(await efforts.filter({ visible: true }).count());
      }
      const state = parseChatGptEffortSliderState(
        await slider.getAttribute("aria-valuemin"),
        await slider.getAttribute("aria-valuemax"),
        await slider.getAttribute("aria-valuenow")
      );
      if (!state) throw new Error("ChatGPT effort slider exposed an invalid ARIA range");
      return capabilitiesFromEffortCount(state.max - state.min + 1);
    } finally {
      waitAbort.abort();
    }
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}
