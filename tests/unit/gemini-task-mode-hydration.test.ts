import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import {
  isGeminiTaskModeActive,
  selectGeminiTaskMode,
} from "../../open-sse/executors/gemini-web/taskMode.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";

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
