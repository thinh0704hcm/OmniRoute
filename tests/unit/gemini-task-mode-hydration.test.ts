import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import type { GeminiAutomationPage } from "../../open-sse/executors/gemini-web/modeSelection.ts";
import {
  GEMINI_MODEL_CONTROL_TIMEOUT_MS,
  selectGeminiModel,
} from "../../open-sse/executors/gemini-web/modeSelection.ts";
import {
  isGeminiTaskModeActive,
  selectGeminiTaskMode,
} from "../../open-sse/executors/gemini-web/taskMode.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  assertGeminiTaskPageSignedIn,
  WebAccountLoginError,
} from "../../open-sse/utils/webAccountLogin.ts";

const { chromium } = await loadPatchright();
const executablePath = [process.env.CHATGPT_WEB_CODEX_CHROME_PATH, chromium.executablePath()].find(
  (path): path is string => Boolean(path && existsSync(path))
);

test(
  "selectGeminiTaskMode waits for delayed Task segmented button hydration after composer mount",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 20_000 },
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext();
      await context.route("https://gemini.google.com/app", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <div class="ql-editor" contenteditable="true"></div>
            <script>
              setTimeout(() => {
                const btn = document.createElement("button");
                btn.className = "gem-segmented-button";
                btn.setAttribute("aria-pressed", "false");
                btn.textContent = "Task";
                btn.onclick = () => btn.setAttribute("aria-pressed", "true");
                document.body.append(btn);
              }, 400);
            </script>`,
        })
      );
      const page = await context.newPage();
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      const selected = await selectGeminiTaskMode(page);
      assert.equal(await isGeminiTaskModeActive(selected), true);
    } finally {
      await browser.close();
    }
  }
);

test("selectGeminiModel waits GEMINI_MODEL_CONTROL_TIMEOUT_MS for mode menu button in task mode", async () => {
  const timeouts: Array<number | undefined> = [];
  const page: GeminiAutomationPage = {
    waitForSelector: async (_sel: string, opts?: { timeout?: number }) => {
      timeouts.push(opts?.timeout);
      return { click: async () => {} };
    },
    click: async () => {},
    keyboard: { press: async () => {} },
    waitForTimeout: async () => {},
    evaluate: async (expr: string) =>
      expr.includes("findMenuOptionInPage")
        ? { testId: "bard-mode-option-4-neon", checked: true, locked: false }
        : false,
  };
  assert.equal(GEMINI_MODEL_CONTROL_TIMEOUT_MS, 20_000);
  const res = await selectGeminiModel(page, "gemini-4-neon", undefined, true);
  assert.equal(res.confirmed, true);
  assert.equal(timeouts[0], 20_000);
});

test(
  "assertGeminiTaskPageSignedIn rejects signed-out Gemini page with hidden ServiceLogin link and visible mavatar-sign-in-button",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 20_000 },
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext();
      await context.route("https://gemini.google.com/app", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <a style="display:none" href="https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app">Sign in</a>
            <gem-button class="gds-body-m mavatar-sign-in-button gem-button"><button>Sign in</button></gem-button>
            <div class="ql-editor" contenteditable="true"></div>`,
        })
      );
      const page = await context.newPage();
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      await assert.rejects(
        () => assertGeminiTaskPageSignedIn(page),
        (err: unknown) =>
          err instanceof WebAccountLoginError && /session expired/i.test(err.message)
      );
    } finally {
      await browser.close();
    }
  }
);

test(
  "assertGeminiTaskPageSignedIn ignores hidden ServiceLogin link and mavatar-sign-in-button inside model-response",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 20_000 },
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext();
      await context.route("https://gemini.google.com/app", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <a style="display:none" href="https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app">Sign in</a>
            <div class="ql-editor" contenteditable="true"></div>
            <model-response><gem-button class="mavatar-sign-in-button"><button>Sign in</button></gem-button></model-response>`,
        })
      );
      const page = await context.newPage();
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      await assert.doesNotReject(() => assertGeminiTaskPageSignedIn(page));
    } finally {
      await browser.close();
    }
  }
);
