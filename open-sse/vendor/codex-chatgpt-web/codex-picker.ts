import type { Locator, Page } from "playwright-core";
import { setTimeout as wait } from "node:timers/promises";
import { ChatGptWebAdapterError } from "./adapters/chatgpt-web/adapter-error";
import { captureChatGptCodexNavigationFailure } from "./adapters/chatgpt-web/browser-diagnostics";
import { parseChatGptEffortSliderState, parseChatGptEffortStepperState } from "./chatgpt-session";

export const CODEX_WEB_COMPOSER_SELECTOR = '[data-codex-composer="true"][contenteditable="true"]';
const SIDEBAR = "#app-shell-sidebar";
const CODEX_ITEM = '[id$="-builtin:codex"]';
const PICKER_TRIGGER = [
  '[data-codex-intelligence-trigger="true"]',
  'button:has([class*="ModelPickerTriggerModelGroup-"])',
  '[role="combobox"]:has([class*="ModelPickerTriggerModelGroup-"])',
].join(", ");
const MENU =
  '[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]';
const ROW = '[role="menuitemradio"], [role="option"], [role="radio"], [role="menuitem"]';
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
const MODE_FAILURE_MESSAGES = {
  sidebar: "ChatGPT did not expose the sidebar menu for Codex mode.",
  "sidebar-trigger": "ChatGPT could not open the sidebar menu for Codex mode.",
  "codex-item": "ChatGPT did not expose a Codex entry in the sidebar menu.",
  "codex-select": "ChatGPT could not select Codex in the sidebar menu.",
  composer: "ChatGPT did not expose an active Codex composer.",
  "payment-dialog": PAYMENT_DIALOG_ERROR,
  "dismiss-payment": PAYMENT_DIALOG_ERROR,
};

/** The failed-renewal prompt can open at any time. Only its close button is ever used. */
function paymentControls(page: Page) {
  const paymentDialog = visible(
    page.getByRole("dialog", { name: /^review payment method$/i }).or(
      page.getByRole("dialog").filter({
        has: page.getByRole("heading", { name: /^review payment method$/i }),
      })
    )
  );
  const dismissPayment = visible(
    paymentDialog.getByRole("button", { name: /^(?:close(?: dialog)?|dismiss)$/i })
  );
  return { paymentDialog, dismissPayment };
}

const watchedPages = new WeakSet<Page>();

async function watchPaymentDialog(page: Page) {
  if (watchedPages.has(page) || typeof page.addLocatorHandler !== "function") return;
  watchedPages.add(page);
  const { dismissPayment } = paymentControls(page);
  await page.addLocatorHandler(dismissPayment, async () => {
    await dismissPayment.click({ timeout: CONTROL_TIMEOUT }).catch(() => {});
  });
}

/** The payment prompt closes open menus whenever it appears, so a picker step gets one more try. */
async function retryPickerStep<T>(page: Page, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch {
    const { dismissPayment } = paymentControls(page);
    if ((await dismissPayment.count()) === 1) {
      await dismissPayment.click({ timeout: CONTROL_TIMEOUT }).catch(() => {});
    }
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
  const { paymentDialog, dismissPayment } = paymentControls(page);
  await watchPaymentDialog(page);

  let stage: keyof typeof MODE_FAILURE_MESSAGES = "sidebar";
  let openedMenu = false;
  let openedAt = 0;
  let selectedCodex = false;
  let dismissedPayment = false;
  let retriedSidebarClick = false;
  const deadline = Date.now() + MODE_TIMEOUT;
  try {
    do {
      requireChatGptOrigin(page);
      if (!dismissedPayment && (await dismissPayment.count()) === 1) {
        stage = "dismiss-payment";
        // The page handler may close it first, which leaves this click nothing to hit.
        await dismissPayment.click({ timeout: ACTIVATE_CLICK_TIMEOUT }).catch(() => {});
        dismissedPayment = true;
      }
      const paymentOpen = (await paymentDialog.count()) > 0;
      if (!paymentOpen && (await composer.count()) === 1) return;
      if (paymentOpen) {
        stage = "payment-dialog";
      } else if (!selectedCodex && (await item.count()) === 1) {
        stage = "codex-select";
        await item.click({ timeout: CONTROL_TIMEOUT });
        selectedCodex = true;
        stage = "composer";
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
  const known = visible(page.locator(PICKER_TRIGGER));
  return firstVisible(async () => {
    const knownCount = await known.count();
    if (knownCount === 1) return known;
    if (knownCount > 1) return undefined;

    const composer = codexWebComposer(page);
    if ((await composer.count()) !== 1) return undefined;
    const main = composer.locator("xpath=ancestor::main[1]");
    const candidates = visible(main.locator('button[aria-haspopup="menu"][aria-expanded]'));
    let trigger: Locator | undefined;
    for (const button of await candidates.all()) {
      if (!(await button.isEnabled())) continue;
      const label =
        (await button.getAttribute("aria-label", { timeout: CONTROL_TIMEOUT })) ||
        (await button.innerText({ timeout: CONTROL_TIMEOUT }));
      if (!codexWebModelId(label.trim())) continue;
      if (trigger) return undefined;
      trigger = button;
    }
    return trigger;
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

async function modelRows(page: Page) {
  const trigger = await modelTrigger(page);
  const menu = await menuFor(page, trigger);
  if (!(await rows(menu)).some(({ label }) => codexWebModelId(label))) {
    const toggle = visible(menu.locator(MODEL_VIEW_TOGGLE));
    if ((await toggle.count()) === 1) await toggle.click({ timeout: CONTROL_TIMEOUT });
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

async function locateEffortControl(
  page: Page,
  trigger: Locator
): Promise<EffortControl | undefined> {
  const menu = await menuFor(page, trigger);
  const slider = visible(menu.locator('[role="slider"]'));
  const native = (await slider.count()) === 1;
  const control = native ? slider : visible(menu.locator('[role="menuitem"]:has([role="status"])'));
  if ((await control.count()) !== 1) return undefined;
  // ChatGPT nests an ARIA-only slider inside a focusable menu row that owns the arrow keys.
  const row = native ? control.locator("xpath=ancestor::*[@role='menuitem'][1]") : control;
  return { menu, control, native, keyTarget: (await row.count()) === 1 ? row : control };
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
  try {
    if (await record(true)) return found;
    for (const direction of [1, -1] as const) {
      while (direction > 0 ? value < initial.max : value > initial.min) {
        if ((await step(direction)) === undefined) break;
        if (await record(value === initial.value)) return found;
      }
    }
    return found.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
  } finally {
    if (!matched) {
      try {
        while (value !== initial.value) {
          if ((await step(value < initial.value ? 1 : -1)) === undefined) break;
        }
      } catch {
        // Restoring the account's default effort is best effort; the menu is closed next.
      }
    }
  }
}

function closeMenu(page: Page) {
  return page.keyboard.press("Escape");
}

export async function readChatGptCodexPicker(page: Page): Promise<CodexWebPickerModel[]> {
  await enterChatGptCodexMode(page);
  return retryPickerStep(page, () => readPickerModels(page));
}

async function readPickerModels(page: Page): Promise<CodexWebPickerModel[]> {
  const choices = await modelRows(page);
  const initial = choices.find(({ checked }) => checked)?.id;
  const ids = [...new Set(choices.map(({ id }) => id))];
  await closeMenu(page);
  const models: CodexWebPickerModel[] = [];
  try {
    for (const id of ids) {
      const name = await selectModel(page, id);
      try {
        const options = await effortChoices(page);
        const efforts = [...new Set(options.map(({ effort }) => effort))];
        const defaultEffort = options.find(({ checked }) => checked)?.effort;
        models.push({ id, name, efforts, ...(defaultEffort ? { defaultEffort } : {}) });
      } finally {
        await closeMenu(page);
      }
    }
    return models;
  } finally {
    if (initial) {
      await selectModel(page, initial).catch(() => {});
      await closeMenu(page).catch(() => {});
    }
  }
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
    // Read back the applied model from the same trigger or the selected radio.
    const trigger = await modelTrigger(page);
    await firstVisible(async () => {
      const label = (await trigger.innerText({ timeout: CONTROL_TIMEOUT })).trim();
      if (codexWebModelId(label) === selection.modelId) return true;
      const selected = (await modelRows(page)).find(({ checked }) => checked);
      return selected?.id === selection.modelId ? true : undefined;
    }, "ChatGPT did not confirm the selected Codex model.");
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
