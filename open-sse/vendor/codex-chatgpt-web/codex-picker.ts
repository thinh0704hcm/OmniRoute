import type { Locator, Page } from "playwright-core";
import { setTimeout as wait } from "node:timers/promises";
import { ChatGptWebAdapterError } from "./adapters/chatgpt-web/adapter-error";
import { captureChatGptCodexNavigationFailure } from "./adapters/chatgpt-web/browser-diagnostics";
import { parseChatGptEffortSliderState, parseChatGptEffortStepperState } from "./chatgpt-session";

export const CODEX_WEB_COMPOSER_SELECTOR = '[data-codex-composer="true"][contenteditable="true"]';
const SIDEBAR = "#app-shell-sidebar";
const CODEX_ITEM = '[id$="-builtin:codex"]';
const CODEX_INTEL_TRIGGER = '[data-codex-intelligence-trigger="true"]';
const MODEL_GROUP_TRIGGER = [
  'button:has([class*="ModelPickerTriggerModelGroup-"])',
  '[role="combobox"]:has([class*="ModelPickerTriggerModelGroup-"])',
].join(", ");
const MENU =
  '[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]';
const ROW =
  '[role="menuitemradio"], [role="option"], [role="radio"], [role="menuitem"]:not(:has([role="slider"], [role="status"]))';
const MODEL_VIEW_TOGGLE = '[data-model-picker-view-toggle="true"]:not([aria-hidden="true"])';
const CONTROL_TIMEOUT = 8_000;
const ACTIVATE_CLICK_TIMEOUT = 3_000;

export type CodexWebEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type CodexWebPickerModel = {
  id: string;
  name: string;
  efforts: CodexWebEffort[];
  defaultEffort?: CodexWebEffort;
};

type PickerRow = {
  option: Locator;
  label: string;
  checked: boolean;
};

function visible(locator: Locator) {
  return locator.filter({ visible: true });
}

async function firstVisible<T>(read: () => Promise<T | undefined>, error: string): Promise<T> {
  const end = Date.now() + CONTROL_TIMEOUT;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await wait(100);
  } while (Date.now() < end);
  throw new Error(error);
}

function requireChatGptOrigin(page: Page) {
  if (URL.parse(page.url())?.origin !== "https://chatgpt.com") {
    throw new Error("Codex mode must stay on chatgpt.com.");
  }
}

export function codexWebComposer(page: Page): Locator {
  return visible(page.locator(CODEX_WEB_COMPOSER_SELECTOR));
}

const MODE_TIMEOUT = 25_000;
const MENU_RETRY = 3_000;
const PAYMENT_DIALOG_ERROR = "Close the Review payment method dialog in ChatGPT and try again.";
const PAYMENT_HEADING_RE = /review(?: your)? payment method|update(?: your)? payment method/i;
const PAYMENT_WALL_BUTTON_RE =
  /^(?:pay now|update payment(?: method)?|review payment(?: method)?|manage billing|add new)$/i;
const MODE_FAILURE_MESSAGES = {
  sidebar: "ChatGPT did not expose the sidebar menu for Codex mode.",
  "sidebar-trigger": "ChatGPT could not open the sidebar menu for Codex mode.",
  "codex-item": "ChatGPT did not expose a Codex entry in the sidebar menu.",
  "codex-select": "ChatGPT could not select Codex in the sidebar menu.",
  composer: "ChatGPT did not expose an active Codex composer.",
  "payment-dialog": PAYMENT_DIALOG_ERROR,
  "dismiss-payment": PAYMENT_DIALOG_ERROR,
};

/** The failed-renewal prompt can open at any time. Only its close button or Escape is ever used. */
function paymentControls(page: Page) {
  const dialogs = visible(page.locator('dialog[open], [role="dialog"], [role="alertdialog"]'));
  const billingButton = visible(page.getByRole("button", { name: PAYMENT_WALL_BUTTON_RE }));
  const paymentDialog = page
    .getByRole("dialog", { name: PAYMENT_HEADING_RE })
    .or(page.getByRole("alertdialog", { name: PAYMENT_HEADING_RE }))
    .or(
      dialogs.filter({
        has: visible(
          page.locator('h1, h2, h3, [role="heading"]').filter({ hasText: PAYMENT_HEADING_RE })
        ),
      })
    )
    .or(
      dialogs.filter({ hasText: /review(?: your)? payment method/i }).filter({ has: billingButton })
    )
    .filter({ visible: true });
  const dismissPayment = visible(
    paymentDialog
      .getByRole("button", {
        name: /^(?:close(?: dialog| modal)?|dismiss|not now|later|maybe later|skip|×|✕|✖)$/i,
      })
      .or(paymentDialog.locator('button[data-testid="close-button"]'))
  );
  return { paymentDialog, dismissPayment };
}

export async function dismissChatGptPaymentDialogIfPresent(page: Page): Promise<boolean> {
  if (typeof page.getByRole !== "function") return false;
  const { paymentDialog, dismissPayment } = paymentControls(page);
  if ((await paymentDialog.count()) === 0) return false;
  if ((await dismissPayment.count()) >= 1) {
    await dismissPayment
      .first()
      .click({ timeout: ACTIVATE_CLICK_TIMEOUT })
      .catch(() => {});
  } else {
    await page.keyboard.press("Escape").catch(() => {});
  }
  return true;
}

const watchedPages = new WeakSet<Page>();

async function watchPaymentDialog(page: Page) {
  if (watchedPages.has(page) || typeof page.addLocatorHandler !== "function") return;
  watchedPages.add(page);
  const { dismissPayment } = paymentControls(page);
  await page.addLocatorHandler(dismissPayment, async () => {
    await dismissPayment
      .first()
      .click({ timeout: CONTROL_TIMEOUT })
      .catch(() => {});
  });
}

/** The payment prompt closes open menus whenever it appears, so a picker step gets one more try. */
async function retryPickerStep<T>(page: Page, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch {
    await dismissChatGptPaymentDialogIfPresent(page);
    await closeMenu(page);
    return step();
  }
}

/** A long model list can end under the composer footer, which swallows pointer clicks. */
async function activate(option: Locator) {
  try {
    await option.click({ timeout: ACTIVATE_CLICK_TIMEOUT });
  } catch {
    await option.press("Enter", { timeout: CONTROL_TIMEOUT });
  }
}

export async function enterChatGptCodexMode(page: Page): Promise<void> {
  const sidebar = page.locator(SIDEBAR);
  const composer = codexWebComposer(page);
  const item = visible(page.locator(CODEX_ITEM));
  const explore = visible(
    sidebar
      .getByRole("button", { name: /^explore$/i })
      .and(sidebar.locator('button[aria-haspopup="dialog"]'))
  );
  const more = visible(sidebar.getByRole("button", { name: /^(?:more|more apps|more items)$/i }));
  const overflow = visible(
    sidebar.locator(
      'nav [class~="group/nav-list"] > button:nth-child(5):is([aria-haspopup="menu"], [aria-haspopup="true"]):has(> span > svg)'
    )
  );
  const { paymentDialog } = paymentControls(page);
  await watchPaymentDialog(page);

  let stage: keyof typeof MODE_FAILURE_MESSAGES = "sidebar";
  let openedMenu = false;
  let openedAt = 0;
  let selectedCodex = false;
  let dismissedPayment = false;
  let paymentDismissAttempts = 0;
  let paymentDismissedAt = 0;
  let retriedSidebarClick = false;
  const deadline = Date.now() + MODE_TIMEOUT;
  try {
    do {
      requireChatGptOrigin(page);
      if (
        paymentDismissAttempts < 3 &&
        Date.now() - paymentDismissedAt >= 2_000 &&
        (await paymentDialog.count()) > 0
      ) {
        stage = "dismiss-payment";
        // Safely close via Close/Dismiss/Not now or Escape; never block or click billing controls.
        await dismissChatGptPaymentDialogIfPresent(page);
        paymentDismissAttempts += 1;
        paymentDismissedAt = Date.now();
        dismissedPayment = true;
      }
      if ((await composer.count()) === 1) return;
      if (!selectedCodex && (await item.count()) === 1) {
        stage = "codex-select";
        const timeout = Math.min(CONTROL_TIMEOUT, deadline - Date.now());
        if (timeout <= 0) break;
        try {
          try {
            await item.click({ timeout });
          } catch (clickError) {
            const isTimeout = clickError instanceof Error && clickError.name === "TimeoutError";
            if (isTimeout && (await item.count()) !== 1) {
              throw clickError;
            }
            let pressFailed = false;
            try {
              const fallbackTimeout = Math.min(2_000, Math.max(500, deadline - Date.now()));
              await item.press("Enter", { timeout: fallbackTimeout });
            } catch {
              pressFailed = true;
            }
            if ((await item.count()) === 1 && (await codexWebComposer(page).count()) === 0) {
              try {
                await item.dispatchEvent("click");
              } catch (dispatchError) {
                if (pressFailed) throw dispatchError;
              }
            } else if (pressFailed) {
              throw clickError;
            }
          }
          selectedCodex = true;
          stage = "composer";
        } catch (error) {
          if (
            !(error instanceof Error && error.name === "TimeoutError") ||
            page.isClosed() ||
            Date.now() >= deadline
          ) {
            throw error;
          }
          await dismissChatGptPaymentDialogIfPresent(page);
          openedAt = 0;
        }
      } else if (!selectedCodex && Date.now() - openedAt > MENU_RETRY) {
        // A click before hydration does nothing, and a late prompt closes the menu: try again.
        if (openedMenu) await closeMenu(page);
        for (const trigger of [explore, more, overflow]) {
          if ((await trigger.count()) !== 1) continue;
          stage = "sidebar-trigger";
          if (
            retriedSidebarClick &&
            !openedMenu &&
            (await trigger.and(page.locator('[aria-expanded="true"]')).count()) === 1
          ) {
            break;
          }
          const timeout = Math.min(CONTROL_TIMEOUT, deadline - Date.now());
          if (timeout <= 0) break;
          try {
            await trigger.click({ timeout });
          } catch (error) {
            if (
              retriedSidebarClick ||
              !(error instanceof Error && error.name === "TimeoutError") ||
              page.isClosed() ||
              Date.now() >= deadline
            ) {
              throw error;
            }
            retriedSidebarClick = true;
            break;
          }
          openedMenu = true;
          openedAt = Date.now();
          stage = "codex-item";
          break;
        }
      }
      await wait(100);
    } while (Date.now() < deadline);
    throw new Error("ChatGPT did not expose an active Codex composer.");
  } catch {
    captureChatGptCodexNavigationFailure({
      stage,
      openedMenu,
      selectedCodex,
      dismissedPayment,
    });
    throw new ChatGptWebAdapterError(
      page.isClosed()
        ? "The browser page closed while opening Codex mode."
        : MODE_FAILURE_MESSAGES[stage],
      {
        status: 502,
        errorType: "upstream_server_error",
        code: "chatgpt_codex_mode_unavailable",
        retryable: true,
      }
    );
  }
}

export function codexWebModelId(label: string): string | undefined {
  const normalized = label.normalize("NFKC").replace(/[‐‑–—]/g, "-");
  const model = normalized.match(
    /^(?:Select\s+)?(GPT[- ]\d+(?:\.\d+)?(?:[- ](?:Astra|Sol|Luna|Terra|Pro|Codex|Spark|Mini))?)(?![\w.-])/i
  )?.[1];
  return model?.toLowerCase().replace(/\s+/g, "-");
}

function effortOf(label: string): CodexWebEffort | undefined {
  const firstLine = label.split(/[\n,]/, 1)[0].trim().replace(/[-_]/g, " ").toLowerCase();
  switch (firstLine) {
    case "low":
    case "light":
    case "instant":
      return "low";
    case "medium":
    case "standard":
      return "medium";
    case "high":
    case "extended":
      return "high";
    case "extra high":
    case "xhigh":
      return "xhigh";
    case "max":
    case "pro":
    case "ultra":
      return "max";
    default:
      return undefined;
  }
}

async function rows(menu: Locator): Promise<PickerRow[]> {
  const available: PickerRow[] = [];
  for (const option of await visible(menu.locator(ROW)).all()) {
    if (!(await option.isEnabled())) continue;
    const quick = { timeout: CONTROL_TIMEOUT };
    const label = (
      (await option.getAttribute("aria-label", quick)) || (await option.innerText(quick))
    ).trim();
    const checked =
      (await option.getAttribute("aria-checked")) === "true" ||
      (await option.getAttribute("aria-selected")) === "true" ||
      (await option.getAttribute("data-state")) === "checked";
    if (label) available.push({ option, label, checked });
  }
  return available;
}

async function modelTrigger(page: Page): Promise<Locator> {
  const intel = visible(page.locator(CODEX_INTEL_TRIGGER));
  const pageGroup = visible(page.locator(MODEL_GROUP_TRIGGER));
  return firstVisible(async () => {
    if ((await intel.count()) === 1) return intel;

    const composer = codexWebComposer(page);
    if ((await composer.count()) === 1) {
      const main = composer.locator("xpath=ancestor::main[1]");
      const mainIntel = visible(main.locator(CODEX_INTEL_TRIGGER));
      if ((await mainIntel.count()) === 1) return mainIntel;
      const mainGroup = visible(main.locator(MODEL_GROUP_TRIGGER));
      if ((await mainGroup.count()) === 1) return mainGroup;

      const candidates = visible(main.locator('button[aria-haspopup="menu"][aria-expanded]'));
      let trigger: Locator | undefined;
      for (const button of await candidates.all()) {
        if (!(await button.isEnabled())) continue;
        const label =
          (await button.getAttribute("aria-label", { timeout: CONTROL_TIMEOUT })) ||
          (await button.innerText({ timeout: CONTROL_TIMEOUT }));
        if (!codexWebModelId(label.trim())) continue;
        if (trigger) {
          trigger = undefined;
          break;
        }
        trigger = button;
      }
      if (trigger) return trigger;
    }

    if ((await pageGroup.count()) === 1) return pageGroup;
    return undefined;
  }, "ChatGPT did not expose a unique Codex model picker trigger.");
}

async function menuFor(page: Page, trigger: Locator): Promise<Locator> {
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click({ timeout: CONTROL_TIMEOUT });
  }
  return firstVisible(async () => {
    const controlsId = await trigger.getAttribute("aria-controls");
    const popup = controlsId
      ? visible(page.locator(`[id=${JSON.stringify(controlsId)}]`))
      : visible(page.locator(MENU));
    if ((await popup.count()) === 1) return popup;
    return undefined;
  }, "ChatGPT did not open a unique Codex picker menu.");
}

async function isLocatorDisabled(locator: Locator): Promise<boolean> {
  if ((await locator.count()) !== 1) return false;
  const ariaDisabled = await locator.getAttribute("aria-disabled").catch(() => null);
  if (ariaDisabled === "true") return true;
  const disabled = await locator.getAttribute("disabled").catch(() => null);
  return disabled !== null && disabled !== "false";
}

async function findEffortControl(menu: Locator) {
  const slider = visible(menu.locator('[role="slider"]'));
  const native = (await slider.count()) === 1;
  const control = native ? slider : visible(menu.locator('[role="menuitem"]:has([role="status"])'));
  if ((await control.count()) !== 1) return undefined;
  // ChatGPT nests an ARIA-only slider inside a focusable menu row that owns the arrow keys.
  const row = native ? control.locator("xpath=ancestor::*[@role='menuitem'][1]") : control;
  const rowCount = await row.count();
  if ((await isLocatorDisabled(control)) || (rowCount === 1 && (await isLocatorDisabled(row)))) {
    return undefined;
  }
  return { menu, control, native, keyTarget: rowCount === 1 ? row : control };
}

async function hasActiveEffortView(menu: Locator): Promise<boolean> {
  const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
  if ((await toggle.count()) !== 1) return false;
  return Boolean(await findEffortControl(menu));
}

async function ensureModelsView(menu: Locator): Promise<void> {
  const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
  if ((await toggle.count()) !== 1) return;
  await toggle.click({ timeout: CONTROL_TIMEOUT });
  const transitionDeadline = Date.now() + 1_000;
  while (Date.now() < transitionDeadline && (await hasActiveEffortView(menu))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function modelRows(page: Page) {
  const trigger = await modelTrigger(page);
  const menu = await menuFor(page, trigger);
  if (
    (await hasActiveEffortView(menu)) ||
    !(await rows(menu)).some(({ label }) => codexWebModelId(label))
  ) {
    await ensureModelsView(menu);
  }
  return firstVisible(async () => {
    const choices = (await rows(menu)).flatMap((row) => {
      const id = codexWebModelId(row.label);
      return id ? [{ ...row, id }] : [];
    });
    return choices.length ? choices : undefined;
  }, "The Codex model picker did not expose recognizable models.");
}

async function selectModel(page: Page, modelId: string) {
  const choices = (await modelRows(page)).filter(({ id }) => id === modelId);
  if (choices.length !== 1) throw new Error(`The Codex picker does not expose ${modelId}.`);
  const choice = choices[0];
  if (!choice.checked) await activate(choice.option);
  return choice.label.split("\n", 1)[0];
}

async function effortChoices(page: Page, selectedEffort?: CodexWebEffort, notes: string[] = []) {
  const explicit = visible(page.getByRole("button", { name: /^(?:reasoning )?effort\b/i }));
  const trigger = (await explicit.count()) === 1 ? explicit : await modelTrigger(page);
  const menu = await menuFor(page, trigger);
  const choices = async () =>
    (await rows(menu)).flatMap((row) => {
      const effort = effortOf(row.label);
      return effort ? [{ ...row, effort }] : [];
    });
  const slider = visible(menu.locator('[role="slider"]'));
  const stepper = visible(menu.locator('[role="menuitem"]:has([role="status"])'));
  if (!(await choices()).length && (await slider.count()) === 0 && (await stepper.count()) === 0) {
    const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
    if ((await toggle.count()) === 1) await toggle.click({ timeout: CONTROL_TIMEOUT });
  }
  const options = await choices();
  if (options.length) {
    const matching = options.filter(({ effort }) => effort === selectedEffort);
    if (selectedEffort && matching.length === 1 && !matching[0].checked) {
      await activate(matching[0].option);
      return effortChoices(page);
    }
    return options;
  }

  return effortControlChoices(page, trigger, selectedEffort, notes);
}

const EFFORT_ORDER: CodexWebEffort[] = ["low", "medium", "high", "xhigh", "max"];
/** A step the control ignores marks a boundary (a gated level), so it gets a short wait. */
const EFFORT_STEP_TIMEOUT = 2_000;

type EffortControl = { menu: Locator; control: Locator; keyTarget: Locator; native: boolean };

async function readVisibleModels(
  menu: Locator
): Promise<Array<{ id: string; name: string; checked: boolean }>> {
  const seen = new Set<string>();
  const models: Array<{ id: string; name: string; checked: boolean }> = [];
  for (const row of await rows(menu)) {
    const id = codexWebModelId(row.label);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: row.label.split("\n", 1)[0], checked: row.checked });
  }
  return models;
}

async function hasVisibleEffortControl(menu: Locator): Promise<boolean> {
  if ((await visible(menu.locator('[role="slider"]')).count()) > 0) return true;
  if ((await visible(menu.locator('[role="menuitem"]:has([role="status"])')).count()) > 0) {
    return true;
  }
  return (await rows(menu)).some(({ label }) => Boolean(effortOf(label)));
}

async function locateEffortControl(
  page: Page,
  trigger: Locator
): Promise<EffortControl | undefined> {
  const menu = await menuFor(page, trigger);
  const findControl = () => findEffortControl(menu);
  const found = await findControl();
  if (found) return found;
  const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
  if ((await toggle.count()) === 1) {
    await toggle.click({ timeout: CONTROL_TIMEOUT });
    return findControl();
  }
  return undefined;
}

async function effortPosition({ control, native }: EffortControl) {
  if (!native) return parseChatGptEffortStepperState(await control.innerText());
  return parseChatGptEffortSliderState(
    await control.getAttribute("aria-valuemin"),
    await control.getAttribute("aria-valuemax"),
    await control.getAttribute("aria-valuenow")
  );
}

async function effortLabel({ menu, control }: EffortControl) {
  let text = (await control.getAttribute("aria-valuetext")) || (await control.innerText()).trim();
  // The slider can carry no text of its own: "GPT-6.2 Sol Standard, 2 of 4." sits in a
  // separate status line of the same menu.
  const status = menu.locator('[role="status"]');
  if (!text && (await status.count()) === 1) text = (await status.textContent()) ?? "";
  text = text.replace(/,?\s+\d+\s+(?:of|de)\s+\d+.*$/i, "").trim();
  return (
    effortOf(text) ??
    effortOf(text.match(/\b(?:extra[- ]high|light|standard|extended|max|ultra)$/i)?.[0] ?? "")
  );
}

/**
 * Walk a slider or stepper effort control. ChatGPT can advertise levels the account cannot
 * pick (aria 0-3 while the UI never leaves 1), and Radix closes the menu when the control
 * ignores a key, so a step that does not move is a boundary, never a failure.
 */
async function effortControlChoices(
  page: Page,
  trigger: Locator,
  selectedEffort: CodexWebEffort | undefined,
  notes: string[]
): Promise<Array<{ effort: CodexWebEffort; checked: boolean }>> {
  let ctx = await locateEffortControl(page, trigger);
  if (!ctx) return [];
  const initial = await effortPosition(ctx);
  if (!initial) return [];
  let value = initial.value;

  /** Press one arrow key; resolves to the new value, or undefined at a boundary. */
  const step = async (direction: 1 | -1): Promise<number | undefined> => {
    const from = value;
    await ctx!.keyTarget.press(direction > 0 ? "ArrowRight" : "ArrowLeft");
    const end = Date.now() + EFFORT_STEP_TIMEOUT;
    do {
      const now = (await ctx!.menu.count()) === 1 ? (await effortPosition(ctx!))?.value : undefined;
      if (now !== undefined && Math.sign(now - from) === direction) return (value = now);
      await wait(100);
    } while (Date.now() < end);
    const menuOpen = (await ctx!.menu.count()) === 1;
    const focusRole = await page
      .evaluate(() => document.activeElement?.getAttribute("role") ?? "none")
      .catch(() => "unknown");
    notes.push(
      `${direction > 0 ? "right" : "left"} stopped at ${from} of ${initial.min}-${initial.max} (menu ${menuOpen ? "open" : "closed"}, focus ${focusRole})`
    );
    if (!menuOpen) {
      ctx = (await locateEffortControl(page, trigger)) ?? ctx;
      value = (await effortPosition(ctx!))?.value ?? value;
    }
    return undefined;
  };

  const found: Array<{ effort: CodexWebEffort; checked: boolean }> = [];
  let matched = false;
  const record = async (checked: boolean) => {
    const effort = await effortLabel(ctx!);
    if (!effort) return false;
    if (selectedEffort === effort) {
      matched = true;
      found.splice(0, found.length, { effort, checked: true });
      return true;
    }
    if (!found.some((option) => option.effort === effort)) found.push({ effort, checked });
    return false;
  };
  const maxSteps = Math.max(1, initial.max - initial.min);
  const initialEffort = await effortLabel(ctx);
  const preferredOrder =
    selectedEffort &&
    initialEffort &&
    EFFORT_ORDER.indexOf(selectedEffort) < EFFORT_ORDER.indexOf(initialEffort)
      ? ([-1, 1] as const)
      : ([1, -1] as const);
  try {
    if (await record(true)) return found;
    for (const direction of preferredOrder) {
      const seen = new Set<number>([value]);
      for (
        let steps = 0;
        steps < maxSteps && (direction > 0 ? value < initial.max : value > initial.min);
        steps += 1
      ) {
        const next = await step(direction);
        if (next === undefined) break;
        if (await record(next === initial.value)) return found;
        if (seen.has(next)) break;
        seen.add(next);
      }
    }
    return found.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
  } finally {
    if (!matched) {
      try {
        for (let steps = 0; steps < maxSteps && value !== initial.value; steps += 1) {
          const prevDist = Math.abs(value - initial.value);
          const next = await step(value < initial.value ? 1 : -1);
          if (next === undefined || Math.abs(next - initial.value) >= prevDist) break;
        }
      } catch {
        // Restoring the account's default effort is best effort; the menu is closed next.
      }
    }
  }
}

async function closeMenu(page: Page) {
  await page.keyboard.press("Escape").catch(() => {});
  const end = Date.now() + 1_000;
  while (Date.now() < end) {
    const openCount = await visible(page.locator(MENU))
      .count()
      .catch(() => 0);
    if (openCount === 0) return;
    await wait(50);
  }
}

export async function readChatGptCodexPicker(page: Page): Promise<CodexWebPickerModel[]> {
  await enterChatGptCodexMode(page);
  return retryPickerStep(page, () => readPickerModels(page));
}

async function readPickerModels(page: Page): Promise<CodexWebPickerModel[]> {
  const trigger = await modelTrigger(page);
  let menu = await menuFor(page, trigger);
  let discoveredModels: Array<{ id: string; name: string; checked: boolean }> = [];
  let options: Array<{ effort: CodexWebEffort; checked: boolean }> = [];
  try {
    await firstVisible(async () => {
      if ((await readVisibleModels(menu)).length > 0) return true;
      if (await hasVisibleEffortControl(menu)) return true;
      if ((await visible(menu.locator(MODEL_VIEW_TOGGLE)).count()) > 0) return true;
      return undefined;
    }, "The Codex model picker did not expose recognizable models.");
    discoveredModels = await readVisibleModels(menu);
    if (discoveredModels.length === 0) {
      // Live unified picker opens on the effort view first: read efforts once, then toggle once to models.
      if (await hasVisibleEffortControl(menu)) {
        options = await effortChoices(page);
      }
      menu = await menuFor(page, trigger);
      discoveredModels = await readVisibleModels(menu);
      if (discoveredModels.length === 0) {
        const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
        if ((await toggle.count()) === 1) await toggle.click({ timeout: CONTROL_TIMEOUT });
        discoveredModels = await firstVisible(async () => {
          const found = await readVisibleModels(menu);
          return found.length ? found : undefined;
        }, "The Codex model picker did not expose recognizable models.");
      }
    } else if (await hasVisibleEffortControl(menu)) {
      options = await effortChoices(page);
    } else {
      const explicit = visible(page.getByRole("button", { name: /^(?:reasoning )?effort\b/i }));
      if ((await explicit.count()) === 1) await closeMenu(page);
      options = await effortChoices(page);
    }
  } finally {
    await closeMenu(page).catch(() => {});
  }
  const efforts = [...new Set(options.map(({ effort }) => effort))];
  const defaultEffort = options.find(({ checked }) => checked)?.effort;
  return discoveredModels.map(({ id, name }) => ({
    id,
    name,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  }));
}

export async function selectChatGptCodexPicker(
  page: Page,
  selection: { modelId: string; effort?: CodexWebEffort }
): Promise<void> {
  await enterChatGptCodexMode(page);
  await retryPickerStep(page, () => applyPickerSelection(page, selection));
}

async function applyPickerSelection(
  page: Page,
  selection: { modelId: string; effort?: CodexWebEffort }
): Promise<void> {
  try {
    await selectModel(page, selection.modelId);
    // Read back the applied model from the trigger first, falling back once to the open menu.
    const trigger = await modelTrigger(page);
    const confirmEnd = Date.now() + 1_500;
    let confirmedByTrigger = false;
    while (Date.now() < confirmEnd) {
      const label = (await trigger.innerText({ timeout: CONTROL_TIMEOUT })).trim();
      if (codexWebModelId(label) === selection.modelId) {
        confirmedByTrigger = true;
        break;
      }
      await wait(100);
    }
    if (!confirmedByTrigger) {
      const menu = await menuFor(page, trigger);
      if ((await hasActiveEffortView(menu)) || !(await readVisibleModels(menu)).length) {
        await ensureModelsView(menu);
      }
      await firstVisible(async () => {
        const selected = (await readVisibleModels(menu)).find(({ checked }) => checked);
        return selected?.id === selection.modelId ? true : undefined;
      }, "ChatGPT did not confirm the selected Codex model.");
    }
    await closeMenu(page);
    if (!selection.effort) return;
    const notes: string[] = [];
    const options = await effortChoices(page, selection.effort, notes);
    if (!options.some(({ effort, checked }) => effort === selection.effort && checked)) {
      const detail = notes.length ? ` Effort control: ${notes.join("; ")}.` : "";
      throw new Error(
        `The Codex picker does not expose or confirm ${selection.effort} effort for ${selection.modelId}.${detail}`
      );
    }
  } finally {
    await closeMenu(page);
  }
}
