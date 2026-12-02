import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright-core";

import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import { ChatGptBrowserWorker } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";

const { chromium } = await loadPatchright();
const executablePath = chromium.executablePath();

test(
  "Codex Web reattaches a mutated prompt once and only accepts exact readback",
  { skip: !existsSync(executablePath), timeout: 35_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div data-codex-composer="true" role="textbox" contenteditable="true" style="min-height: 20px"></div>
      <button type="button" aria-label="Send" onclick="this.dataset.clicked = 'true'">Send</button>
      <script>
        const composer = document.querySelector('[data-codex-composer]');
        composer.oninput = () => {
          if (!composer.textContent.endsWith("Synthetic second paragraph.")) return;
          composer.oninput = null;
          const duplicate = document.createElement("div");
          duplicate.textContent = composer.textContent;
          composer.append(duplicate);
        };
      </script>
    `);
    const worker = ChatGptBrowserWorker.forProvider({
      adapter: "chatgpt-web",
      baseUrl: "https://chatgpt.com",
      defaultModel: "gpt-5.6-sol",
      models: ["gpt-5.6-sol"],
      chatgptWeb: { headed: false, localToolsEnabled: false },
    }) as unknown as {
      attachPromptWithRetry(
        page: Page,
        prompt: string,
        localTools: boolean,
        compaction: boolean,
        baseline: object,
        captureDiagnostic: undefined,
        abortSignal: undefined,
        catalogRefreshAvailable: boolean,
        connectorAttemptBudget: undefined,
        reuseConnector: boolean,
        useCodexMode: boolean
      ): Promise<void>;
      currentSubmissionEvidence(): Promise<undefined>;
      attachedPromptText(page: Page): Promise<string>;
    };
    const evidence = t.mock.method(worker, "currentSubmissionEvidence", async () => undefined);
    const keyboard = t.mock.method(
      page.keyboard,
      "insertText",
      page.keyboard.insertText.bind(page.keyboard)
    );
    const prompt = "Synthetic first paragraph.\nSynthetic second paragraph.";
    await worker.attachPromptWithRetry(
      page,
      prompt,
      false,
      false,
      {},
      undefined,
      undefined,
      false,
      undefined,
      false,
      true
    );

    assert.equal(await worker.attachedPromptText(page), prompt);
    assert.equal(keyboard.mock.callCount(), 1);
    assert.ok(evidence.mock.callCount() >= 2);
    assert.equal(
      await page.getByRole("button", { name: "Send" }).getAttribute("data-clicked"),
      null
    );
  }
);
