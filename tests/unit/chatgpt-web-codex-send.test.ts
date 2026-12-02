import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Locator, Page } from "playwright-core";

import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  ChatGptBrowserWorker,
  chatGptConversationUrl,
} from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";

const { chromium } = await loadPatchright();
const executablePath = chromium.executablePath();

test(
  "Codex Web activates the uniquely named Send button without a test ID",
  { skip: !existsSync(executablePath), timeout: 35_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div role="textbox" data-codex-composer="true" contenteditable="true">Synthetic prompt</div>
      <button type="button" aria-label="Send" onclick="this.dataset.clicked = 'true'">
        <svg aria-hidden="true" width="16" height="16"></svg>
      </button>
      <button type="submit" aria-label="Send later" onclick="this.dataset.clicked = 'true'">Send later</button>
      <button type="button" aria-label="Pay now" onclick="this.dataset.clicked = 'true'">Pay now</button>
      <button type="button" aria-label="Add new" onclick="this.dataset.clicked = 'true'">Add new</button>
    `);
    const worker = ChatGptBrowserWorker.forProvider({
      adapter: "chatgpt-web",
      baseUrl: "https://chatgpt.com",
      defaultModel: "gpt-5.6-sol",
      models: ["gpt-5.6-sol"],
      chatgptWeb: { headed: false, localToolsEnabled: false },
    }) as unknown as {
      sendAttachedPrompt(page: Page, baseline: object, useCodexMode: boolean): Promise<string>;
      waitForSubmissionAccepted(): Promise<string>;
    };
    t.mock.method(worker, "waitForSubmissionAccepted", async () => "user_turn");

    assert.equal(await worker.sendAttachedPrompt(page, {}, true), "user_turn");
    assert.equal(
      await page.getByRole("button", { name: "Send", exact: true }).getAttribute("data-clicked"),
      "true"
    );
    for (const name of ["Send later", "Pay now", "Add new"]) {
      assert.equal(
        await page.getByRole("button", { name, exact: true }).getAttribute("data-clicked"),
        null
      );
    }
  }
);

test("Codex Web remembers first-party local conversation URLs for continuation", () => {
  const id = "01234567-1234-1234-1234-0123456789ab";
  const codexUrl = `https://chatgpt.com/local/${id}`;
  const standardUrl = `https://chatgpt.com/c/${id}`;

  assert.equal(chatGptConversationUrl(`${codexUrl}?view=thread#message`, true), codexUrl);
  assert.equal(chatGptConversationUrl(codexUrl, false), undefined);
  assert.equal(chatGptConversationUrl(standardUrl, true), standardUrl);
  assert.equal(chatGptConversationUrl(standardUrl, false), standardUrl);
  assert.equal(chatGptConversationUrl(`${codexUrl}/settings`, true), undefined);
  assert.equal(chatGptConversationUrl(`https://example.com/local/${id}`, true), undefined);
});

test(
  "Codex Web binds the new user and assistant messages in a local conversation",
  { skip: !existsSync(executablePath), timeout: 35_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div data-app-shell-active-page="true">
        <div data-rail-chat-transcript="true">
          <div data-virtualized-turn="">
            <div data-turn-key="history-content:turn:old-turn">
              <div data-content-search-turn-key="old-turn">
                <div data-local-conversation-user-anchor="true"
                     data-history-message-id="old-user" data-content-search-unit-key="old-turn:old-user">
                  <h4 data-conversation-role="user">You said:</h4>
                  <div data-user-message-bubble="true">Previous prompt</div>
                </div>
                <div data-local-conversation-final-assistant="true">
                  <div data-history-message-id="msg_old" data-content-search-unit-key="old-turn:msg_old">
                    <h4 data-conversation-role="assistant">ChatGPT said:</h4>
                    <div data-markdown-text-style="assistant-message"><p>Previous answer</p></div>
                    <button aria-label="Copy"></button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div data-virtualized-turn="" id="new-turn" hidden>
            <div data-turn-key="history-content:turn:new-turn">
              <div data-content-search-turn-key="new-turn"></div>
            </div>
          </div>
        </div>
      </div>
      <div data-app-shell-active-page="false">
        <div data-rail-chat-transcript="true">
          <div data-local-conversation-final-assistant="true">
            <div data-history-message-id="msg_new" data-content-search-unit-key="new-turn:msg_new">
              <div data-markdown-text-style="assistant-message"><p>Inactive answer</p></div>
            </div>
          </div>
        </div>
      </div>
      <template id="assistant">
        <div data-local-conversation-final-assistant="true">
          <div data-history-message-id="msg_new" data-content-search-unit-key="new-turn:msg_new">
            <h4 data-conversation-role="assistant">ChatGPT said:</h4>
            <div data-markdown-text-style="assistant-message"><p>CANARY_READY</p></div>
            <div class="turn-action-controls"><button aria-label="Copy"></button></div>
          </div>
        </div>
      </template>
      <div data-codex-composer="true" role="textbox" contenteditable="true">New prompt</div>
      <button type="button" aria-label="Send">Send</button>
      <script>
        const send = document.querySelector('[aria-label="Send"]');
        send.onclick = () => {
          send.dataset.clicks = String(Number(send.dataset.clicks || 0) + 1);
          document.querySelector('[data-codex-composer]').textContent = "";
          const turn = document.querySelector('#new-turn');
          turn.hidden = false;
          turn.querySelector('[data-content-search-turn-key]').innerHTML = \`
            <div data-local-conversation-user-anchor="true"
                 data-history-message-id="new-user" data-content-search-unit-key="new-turn:new-user">
              <h4 data-conversation-role="user">You said:</h4>
              <div data-user-message-bubble="true">New prompt</div>
            </div>\`;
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
      captureSubmissionBaseline(page: Page): Promise<object>;
      currentSubmissionEvidence(page: Page, baseline: object): Promise<string | undefined>;
      sendAttachedPrompt(
        page: Page,
        baseline: object,
        useCodexMode: boolean,
        captureDiagnostic: undefined,
        signal: AbortSignal
      ): Promise<string>;
      waitForNewAssistantTurn(
        page: Page,
        baseline: object,
        deadline: number
      ): Promise<{ locator: Locator }>;
      responseDomSnapshot(
        locator: Locator
      ): Promise<{ visibleText: string; completionActionVisible: boolean }>;
    };

    // tsx preserves function names in the serialized callbacks that run in the page.
    await page.evaluate(() => {
      Reflect.set(globalThis, "__name", (target: unknown) => target);
    });
    const baseline = await worker.captureSubmissionBaseline(page);
    assert.equal(await worker.currentSubmissionEvidence(page, baseline), undefined);
    assert.equal(
      await worker.sendAttachedPrompt(page, baseline, true, undefined, AbortSignal.timeout(4_000)),
      "user_turn"
    );
    assert.equal(await page.getByRole("button", { name: "Send" }).getAttribute("data-clicks"), "1");

    await page.evaluate(() => {
      const answer = document.querySelector<HTMLTemplateElement>("#assistant")!;
      document
        .querySelector("#new-turn [data-content-search-turn-key]")!
        .append(answer.content.cloneNode(true));
    });
    const assistant = await worker.waitForNewAssistantTurn(page, baseline, Date.now() + 4_000);
    assert.equal(await assistant.locator.getAttribute("data-history-message-id"), "msg_new");
    const reply = await worker.responseDomSnapshot(assistant.locator);
    assert.equal(reply.visibleText, "CANARY_READY");
    assert.equal(reply.completionActionVisible, true);
  }
);
