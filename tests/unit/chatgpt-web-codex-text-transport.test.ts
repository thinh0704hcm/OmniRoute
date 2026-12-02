import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import test from "node:test";

import { ChatGptWebCodexExecutor } from "../../open-sse/executors/chatgpt-web-codex.ts";
import { encodeChatGptWebCodexSecrets } from "../../open-sse/executors/chatgpt-web-codex/credentials.ts";
import { ensureConnectionStorageStateFromCredential } from "../../open-sse/executors/chatgpt-web-codex/storageState.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import { ChatGptBrowserWorker } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";
import { chatGptWebExecutionNamespace } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/index.ts";
import { createChatGptTextTools } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/text-tools.ts";
import { writeVerificationMarker } from "../../open-sse/vendor/codex-chatgpt-web/browser-login.ts";
import { parseRequest } from "../../open-sse/vendor/codex-chatgpt-web/responses/parser.ts";
import type { CodexProviderConfig } from "../../open-sse/vendor/codex-chatgpt-web/types.ts";

const tool = {
  type: "function",
  name: "get_secret_number",
  parameters: { type: "object", properties: {} },
};
const conversationUrl = "https://chatgpt.com/c/01234567-1234-1234-1234-0123456789ab";

function nonceFrom(prompt: string): string {
  const match = prompt.match(/"_nonce": "([a-f0-9]+)"/);
  assert.ok(match, "the browser prompt declares the current tool binding");
  return match[1];
}

function makeRequest() {
  const connectionId = randomUUID();
  const secrets = { storageState: { cookies: [], origins: [] } };
  const storagePath = ensureConnectionStorageStateFromCredential(connectionId, secrets);
  writeVerificationMarker(storagePath, {
    solAvailable: false,
    proAvailable: false,
    codexWebModels: [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", efforts: ["low"] }],
  });
  return {
    model: "luna",
    body: {
      model: "luna",
      _nativeCodexPassthrough: true,
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({ thread_id: randomUUID(), turn_id: randomUUID() }),
      },
      input: [{ role: "user", content: "Look up the unique number and tell me its value." }],
    },
    clientResponseFormat: "openai-responses",
    clientHeaders: { originator: "codex_cli_rs" },
    credentials: {
      connectionId,
      apiKey: encodeChatGptWebCodexSecrets(secrets),
      providerSpecificData: { browserCdpEndpoint: "http://127.0.0.1:9222" },
    },
    stream: false,
  };
}

const { chromium } = await loadPatchright();
const chromiumPath = [chromium.executablePath(), "/usr/bin/chromium"].find(existsSync);

test(
  "Codex Web refreshes a saved model with an empty effort list before starting a turn",
  {
    skip: !chromiumPath && "Chromium is unavailable",
    timeout: 30_000,
  },
  async (t) => {
    const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    // The picker is read only from a signed-in page (readSignedInCodexPicker).
    await context.addCookies([
      {
        name: "__Secure-next-auth.session-token",
        value: "fixture-session",
        domain: "chatgpt.com",
        path: "/",
        secure: true,
      },
    ]);
    await context.route("https://chatgpt.com/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
      <div id="prompt-textarea" role="textbox" contenteditable="true" data-codex-composer="true">Ready</div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false">GPT-6.2 Sol</button>
      <div id="models" role="menu" hidden>
        <button role="menuitemradio" aria-checked="true">GPT-6.2 Sol</button>
      </div>
      <button id="effort" aria-label="Reasoning effort" aria-haspopup="menu" aria-controls="efforts" aria-expanded="false">Effort</button>
      <div id="efforts" role="menu" hidden>
        <button role="menuitemradio" aria-checked="true">High</button>
      </div>
      <script>
        for (const [trigger, popup] of [[model, models], [effort, efforts]]) {
          function setOpen(open) {
            popup.hidden = !open;
            trigger.setAttribute("aria-expanded", String(open));
          }
          trigger.onclick = () => setOpen(true);
          document.addEventListener("keydown", (event) => {
            if (event.key === "Escape") setOpen(false);
          });
        }
      </script>`,
      })
    );
    const connect = t.mock.method(chromium, "connectOverCDP", async () => browser);
    t.mock.method(ChatGptBrowserWorker.prototype, "run", async (turn) => {
      const { release } = await turn.prepare();
      try {
        assert.deepEqual(turn.codexPickerSelection, { modelId: "gpt-6.2-sol", effort: "high" });
        turn.onTextDelta?.("Ready.");
        return "Ready.";
      } finally {
        release();
      }
    });
    const request = makeRequest();
    const model = "gpt-6.2-sol";
    const staleModel = { id: model, name: "GPT-6.2 Sol", efforts: [] };
    const providerSpecificData = {
      ...request.credentials.providerSpecificData,
      codexWebModels: [staleModel],
    };
    const savedCatalogs: unknown[] = [];
    const persist = async (update: { providerSpecificData?: Record<string, unknown> }) => {
      savedCatalogs.push(structuredClone(update.providerSpecificData?.codexWebModels));
    };
    const executor = new ChatGptWebCodexExecutor();
    const turn = {
      ...request,
      model,
      body: { ...request.body, model, reasoning: { effort: "high" } },
      credentials: { ...request.credentials, providerSpecificData },
      onCredentialsRefreshed: persist,
    };
    const result = await executor.execute(turn);
    assert.equal(result.response.status, 200, await result.response.clone().text());
    assert.equal(connect.mock.callCount(), 1);
    assert.deepEqual(savedCatalogs[0], [
      { ...staleModel, efforts: ["high"], defaultEffort: "high" },
    ]);
    const second = await executor.execute({
      ...turn,
      body: {
        ...turn.body,
        client_metadata: {
          "x-codex-turn-metadata": JSON.stringify({
            thread_id: randomUUID(),
            turn_id: randomUUID(),
          }),
        },
      },
      credentials: {
        ...turn.credentials,
        providerSpecificData: { ...providerSpecificData, codexWebModels: savedCatalogs[0] },
      },
    });
    assert.equal(second.response.status, 200, await second.response.clone().text());
    assert.equal(connect.mock.callCount(), 1, "a verified catalog does not open another picker");
  }
);

test("Codex Luna returns a client function call without a tunnel and reopens the thread for the result", async (t) => {
  const prompts: string[] = [];
  t.mock.method(ChatGptBrowserWorker.prototype, "run", async (turn) => {
    const { text, release } = await turn.prepare();
    prompts.push(text);
    try {
      assert.deepEqual(turn.codexPickerSelection, { modelId: "gpt-5.6-luna", effort: "low" });
      const nonce = nonceFrom(text);
      const first = prompts.length === 1;
      if (first) assert.equal(turn.webConversation.resume, undefined);
      else {
        assert.equal(turn.webConversation?.resume?.url, conversationUrl);
        assert.equal(turn.webConversation?.resume?.lastTurn, "turn-1");
      }
      const answer = first
        ? '\`\`\`text\n<tool>{"name":"get_secret_number","arguments":{},"_nonce":"' +
          nonce +
          '"}</tool>\n\`\`\`'
        : "The number is 42.";
      turn.onTextDelta?.(answer);
      turn.webConversation?.onUrl(conversationUrl, `turn-${prompts.length}`);
      return answer;
    } finally {
      release();
    }
  });

  const executor = new ChatGptWebCodexExecutor();
  const request = makeRequest();
  const first = await executor.execute({ ...request, body: { ...request.body, tools: [tool] } });
  assert.equal(first.response.status, 200);
  const reply = await first.response.json();
  assert.equal(reply.status, "completed");
  const call = reply.output.find((item) => item.type === "function_call");
  assert.ok(call);
  assert.equal(call.name, tool.name);
  assert.deepEqual(JSON.parse(call.arguments), {});
  assert.doesNotMatch(JSON.stringify(reply), /_nonce|<tool>/);

  const second = await executor.execute({
    ...request,
    stream: true,
    body: {
      ...request.body,
      tools: [tool],
      input: [
        ...request.body.input,
        call,
        { type: "function_call_output", call_id: call.call_id, output: "42" },
      ],
    },
  });
  const stream = await second.response.text();
  assert.match(stream, /response\.completed/);
  assert.match(stream, /The number is 42\./);
  assert.match(prompts[1], /"42"/);
  assert.doesNotMatch(prompts[1], /Look up the unique number/);
  assert.doesNotMatch(stream, /_nonce|<tool>/);
});

test("Codex tool parsing binds calls to the current request's catalog, nonce and tool choice", () => {
  const parsed = parseRequest({ model: "luna", input: "hello", tools: [tool] });
  const tools = createChatGptTextTools(parsed)!;
  const nonce = nonceFrom(tools.prompt);
  const call = (name: string, nonceField: string) =>
    `<tool>{"name":"${name}","arguments":{}${nonceField}}</tool>`;
  assert.deepEqual(tools.read(call(tool.name, ""), "id"), []);
  assert.deepEqual(tools.read(call(tool.name, ',"_nonce":"stale"'), "id"), []);
  assert.deepEqual(tools.read(call("unoffered_tool", `,"_nonce":"${nonce}"`), "id"), []);
  assert.equal(tools.read(call(tool.name, `,"_nonce":"${nonce}"`), "id").length, 1);
  parsed.options.toolChoice = "none";
  assert.equal(createChatGptTextTools(parsed), undefined);
});

test("Codex logs the sanitized Luna error while keeping the public failure generic", async (t) => {
  const secret = "sk-123456789012345678901234567890123456";
  t.mock.method(ChatGptBrowserWorker.prototype, "run", async () => {
    throw new Error(`Browser failed while choosing the model. authorization=Bearer ${secret}`);
  });
  const logs: string[] = [];
  const request = makeRequest();
  const result = await new ChatGptWebCodexExecutor().execute({
    ...request,
    stream: true,
    log: { warn: (_, message) => logs.push(message) },
  });
  const text = await result.response.text();
  assert.match(text, /response\.failed/);
  assert.match(text, /upstream_server_error/);
  assert.doesNotMatch(text, /Browser failed/);
  assert.match(logs.join("\n"), /Browser failed while choosing the model/);
  assert.doesNotMatch(logs.join("\n"), new RegExp(secret));
});

test("account-login worker namespace hashes the session identity without traversing browser objects", () => {
  const session = { id: "session-1", browser: {} };
  Object.assign(session.browser, { session });
  const provider = { chatgptWeb: { authenticatedBrowser: session } } as CodexProviderConfig;
  const namespace = chatGptWebExecutionNamespace(provider);
  assert.equal(chatGptWebExecutionNamespace(provider), namespace);
  session.id = "session-2";
  assert.notEqual(chatGptWebExecutionNamespace(provider), namespace);
});
