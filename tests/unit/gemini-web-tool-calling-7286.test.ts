// Tool calling for the Gemini Web executor (#7286) — Level 2 of the staged
// approach in the issue: wire the existing `webTools.ts` prompt-emulation
// shim (already proven across 11 other web-cookie executors) into
// gemini-web.ts. claude-web (Level 3) is explicitly out of scope.
//
// gemini-web buffers the *entire* Gemini response before returning (it has
// no true token-by-token streaming — see the executor's docblock), so the
// tool-call decision is made once on the full text, then replayed either as
// a buffered JSON completion or a single terminal SSE chunk.

import test from "node:test";
import assert from "node:assert/strict";
import { withGeminiMenu } from "./helpers/geminiWebMenu.ts";

const { GeminiWebExecutor, buildGeminiToolResponse, buildGeminiToolPrompt } =
  await import("../../open-sse/executors/gemini-web.ts");

interface ToolCallLike {
  function: { name: string; arguments: string };
}

interface ChatCompletionLike {
  choices: Array<{
    message: { content: string | null; tool_calls?: ToolCallLike[] };
    finish_reason: string;
  }>;
}

interface StreamChunkLike {
  choices: Array<{
    delta: { role?: string; content?: string; tool_calls?: ToolCallLike[] };
    finish_reason: string | null;
  }>;
}

const GET_WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

// ─── Pure-function tests: buildGeminiToolResponse ───────────────────────────
// (the branching/parsing logic extracted out of the tool-mode path so it is
// directly testable without a full Playwright mock)

test("#7286: well-formed tool call → tool_calls, content:null, finish_reason:tool_calls (non-streaming)", async () => {
  const responseText =
    'Sure, let me check.\n<tool>{"name":"get_weather","arguments":{"city":"Paris"}}</tool>';

  const response = await buildGeminiToolResponse(
    responseText,
    [GET_WEATHER_TOOL],
    false,
    "gemini-3.1-pro",
    "chatcmpl-gwe-test",
    1700000000
  );

  assert.equal(response.status, 200);
  const json = (await response.json()) as ChatCompletionLike;
  const choice = json.choices[0];
  assert.equal(choice.message.content, null);
  assert.equal(choice.finish_reason, "tool_calls");
  assert.equal(choice.message.tool_calls.length, 1);
  assert.equal(choice.message.tool_calls[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments), {
    city: "Paris",
  });
});

test("#7286: malformed <tool> JSON degrades to ordinary chat content — never throws, never a 500", async () => {
  const responseText = "Here's what I found: <tool>{not valid json</tool>";

  const response = await buildGeminiToolResponse(
    responseText,
    [GET_WEATHER_TOOL],
    false,
    "gemini-3.1-pro",
    "chatcmpl-gwe-test",
    1700000000
  );

  assert.equal(response.status, 200);
  const json = (await response.json()) as ChatCompletionLike;
  const choice = json.choices[0];
  assert.equal(choice.finish_reason, "stop");
  assert.equal(choice.message.tool_calls, undefined);
  assert.ok(typeof choice.message.content === "string" && choice.message.content.length > 0);
});

test("#7286: streaming assembly — role chunk, then terminal chunk with delta.tool_calls, then [DONE]", async () => {
  const responseText = '<tool>{"name":"get_weather","arguments":{"city":"Tokyo"}}</tool>';

  const response = await buildGeminiToolResponse(
    responseText,
    [GET_WEATHER_TOOL],
    true,
    "gemini-3.1-pro",
    "chatcmpl-gwe-test",
    1700000000
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "text/event-stream");
  const bodyText = await response.text();
  const dataLines = bodyText
    .split("\n\n")
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => chunk.slice("data: ".length));

  assert.equal(dataLines[dataLines.length - 1], "[DONE]");
  const parsed: StreamChunkLike[] = dataLines
    .slice(0, -1)
    .map((line) => JSON.parse(line) as StreamChunkLike);
  assert.equal(parsed.length, 2, "expected a role chunk + one terminal chunk");
  assert.deepEqual(parsed[0].choices[0].delta, { role: "assistant" });
  assert.equal(parsed[0].choices[0].finish_reason, null);

  const terminal = parsed[1];
  assert.equal(terminal.choices[0].finish_reason, "tool_calls");
  assert.equal(terminal.choices[0].delta.tool_calls?.length, 1);
  assert.equal(terminal.choices[0].delta.tool_calls?.[0].function.name, "get_weather");
});

test("#7286: no <tool> block and no requested tools → toolCalls untouched (plain content passthrough)", async () => {
  const response = await buildGeminiToolResponse(
    "Just a normal answer, nothing to call.",
    [GET_WEATHER_TOOL],
    false,
    "gemini-3.1-pro",
    "chatcmpl-gwe-test",
    1700000000
  );

  const json = (await response.json()) as ChatCompletionLike;
  const choice = json.choices[0];
  assert.equal(choice.finish_reason, "stop");
  assert.equal(choice.message.tool_calls, undefined);
  assert.equal(choice.message.content, "Just a normal answer, nothing to call.");
});

// ─── buildGeminiToolPrompt ───────────────────────────────────────────────────

test("#7286: buildGeminiToolPrompt concatenates the synthetic tool system prompt + last user message", () => {
  const effectiveMessages = [
    { role: "system", content: "TOOL CONTRACT HERE" },
    { role: "user", content: "what's the weather in Paris?" },
  ];
  const prompt = buildGeminiToolPrompt(effectiveMessages);
  assert.equal(prompt, "TOOL CONTRACT HERE\n\nwhat's the weather in Paris?");
});

test("#7286: buildGeminiToolPrompt falls back to the user text alone when there is no system message", () => {
  const effectiveMessages = [{ role: "user", content: "hello" }];
  assert.equal(buildGeminiToolPrompt(effectiveMessages), "hello");
});

// ─── Full executor integration (Playwright mocked) ──────────────────────────
//
// Mirrors the mocking pattern already used in tests/unit/gemini-web.test.ts
// ("Normalizes a bare __Secure-1PSID value..."): fake out `chromium.launch`
// so `execute()` runs the real request/response wiring — including
// `prepareToolMessages` → prompt construction → `parseStreamResponse` →
// `buildGeminiToolResponse` — end to end, proving the tool-mode wiring
// actually reaches the Playwright-driven code path (not just the extracted
// pure function).

function makeStreamGenerateChunk(text: string): string {
  const inner = new Array(80).fill(null);
  inner[4] = [[null, [text]]];
  return `[["wrb.fr", null, ${JSON.stringify(JSON.stringify(inner))}]]`;
}

function makeStreamGenerateRaw(text: string): string {
  return `)]}'\n10\n${makeStreamGenerateChunk(text)}`;
}

interface FakePlaywrightResponse {
  url: () => string;
  text: () => Promise<string>;
  request: () => { method: () => string };
  status: () => number;
}

type FakeResponseHandler = (resp: FakePlaywrightResponse) => Promise<void>;

async function withMockedGeminiBrowser<T>(
  responseText: string,
  fn: (typedPrompt: { value: string }, calls: string[], navigations: string[]) => Promise<T>,
  taskState: "available" | "missing" | "unconfirmed" | "lost" = "available",
  domReply = false
): Promise<T> {
  const playwright = await import("playwright");
  const patchright = await import("patchright");
  const originalLaunch = playwright.chromium.launch;
  const originalPatchrightLaunch = patchright.chromium.launch;
  const typedPrompt = { value: "" };
  const calls: string[] = [];
  const navigations: string[] = [];

  const boundedReply = () => {
    const nonce = typedPrompt.value.match(/"_nonce": "([a-f0-9]+)"/)?.[1];
    return nonce && responseText.startsWith("<tool>")
      ? responseText.replace(/}<\/tool>$/, `,"_nonce":"${nonce}"}</tool>`)
      : responseText;
  };
  const launch = async () => ({
    newContext: async () => ({
      addCookies: async () => {},
      newPage: async () => {
        let respHandler: FakeResponseHandler | null = null;
        let taskSelected = false;
        let currentUrl = "about:blank";
        const taskButton = {
          filter: ({ hasText }: { hasText: RegExp }) => {
            assert.match("Task", hasText);
            assert.doesNotMatch("Chat", hasText);
            return taskButton;
          },
          count: async () => (taskState === "missing" ? 0 : 1),
          click: async () => {
            taskSelected = taskState !== "unconfirmed";
          },
          and: () => ({
            isVisible: async () => taskSelected,
            waitFor: async () => {
              if (!taskSelected) throw new Error("Task selection was not confirmed");
            },
          }),
        };
        const signIn = {
          filter: () => signIn,
          first: () => signIn,
          count: async () => 0,
        };
        const page = {
          on: (event: string, cb: FakeResponseHandler) => {
            if (event === "response") respHandler = cb;
          },
          goto: async (url: string) => {
            navigations.push(url);
            currentUrl = url;
          },
          url: () => currentUrl,
          evaluate: domReply
            ? async (_fn: unknown, args?: { hasTools: boolean }) => {
                if (!args) return 0;
                assert.equal(args.hasTools, true);
                return { text: boundedReply(), generating: false, complete: true };
              }
            : undefined,
          waitForTimeout: async (ms: number) => {
            if (domReply && ms === 200) await new Promise<void>((resolve) => setImmediate(resolve));
            if (domReply && ms > 300) await new Promise<void>(() => {});
          },
          locator: (selector: string) =>
            selector.includes("accounts.google.com") ? signIn : taskButton,
          waitForSelector: async (selector: string) => {
            if (taskState === "lost" && selector.includes("bard-mode-menu-button")) {
              taskSelected = false;
            }
            return { click: async () => {}, textContent: async () => "Pro" };
          },
          keyboard: {
            type: async (text: string) => {
              calls.push("type");
              typedPrompt.value = text;
            },
            insertText: async (text: string) => {
              calls.push("insertText");
              typedPrompt.value = text;
            },
            press: async () => {
              calls.push("press");
              if (currentUrl === "https://gemini.google.com/app") {
                currentUrl += "/ce5a123456789abc";
              }
              if (respHandler && !domReply) {
                await respHandler({
                  url: () => "https://gemini.google.com/_/BardChatUi/data/.../StreamGenerate?x",
                  text: async () => makeStreamGenerateRaw(boundedReply()),
                  request: () => ({ method: () => "POST" }),
                  status: () => 200,
                });
              }
            },
          },
        };
        const menuPage = withGeminiMenu(page);
        // The menu stub answers the menu-button wait itself, so "lost" (model selection
        // drops Task Mode) is simulated on top of it.
        const menuWait = menuPage.waitForSelector;
        menuPage.waitForSelector = async (selector: string, ...rest: unknown[]) => {
          if (taskState === "lost" && selector.includes("bard-mode-menu-button")) {
            taskSelected = false;
          }
          return menuWait(selector, ...rest);
        };
        return menuPage;
      },
    }),
    close: async () => {},
  });
  playwright.chromium.launch = launch as unknown as typeof playwright.chromium.launch;
  patchright.chromium.launch = launch as unknown as typeof patchright.chromium.launch;

  try {
    return await fn(typedPrompt, calls, navigations);
  } finally {
    playwright.chromium.launch = originalLaunch;
    patchright.chromium.launch = originalPatchrightLaunch;
  }
}

async function assertToolCallIntegration(taskMode: boolean, domReply = false) {
  const responseText = '<tool>{"name":"get_weather","arguments":{"city":"Berlin"}}</tool>';

  await withMockedGeminiBrowser(
    responseText,
    async (typedPrompt) => {
      const executor = new GeminiWebExecutor({ taskMode });
      const result = await executor.execute({
        model: "gemini-3.1-pro",
        body: {
          messages: [{ role: "user", content: "what's the weather in Berlin?" }],
          stream: false,
          tools: [GET_WEATHER_TOOL],
        },
        stream: false,
        credentials: { apiKey: "test-cookie" },
        signal: AbortSignal.timeout(10000),
        log: null,
      });

      assert.equal(result.response.status, 200);
      assert.match(typedPrompt.value, /inside a fenced text code block/);
      const json = (await result.response.json()) as ChatCompletionLike;
      const choice = json.choices[0];
      assert.equal(choice.finish_reason, "tool_calls");
      assert.equal(choice.message.tool_calls?.[0].function.name, "get_weather");
    },
    "available",
    domReply
  );
}

test("#7286: executor integration — tools[] present reaches tool_calls end to end", () =>
  assertToolCallIntegration(false));
test("Gemini Task Mode returns emulated tool calls through the same executor", () =>
  assertToolCallIntegration(true));

test("Gemini and Task Mode parse tool envelopes from the DOM fallback", async () => {
  await assertToolCallIntegration(false, true);
  await assertToolCallIntegration(true, true);
});

test("Gemini Task reopens a conversation for its exact tool-result continuation", async () => {
  const responseText = '<tool>{"name":"get_weather","arguments":{"city":"Berlin"}}</tool>';
  await withMockedGeminiBrowser(responseText, async (prompt, _calls, navigations) => {
    const executor = new GeminiWebExecutor({ taskMode: true });
    const messages = [{ role: "user", content: "Get the latest forecast for Berlin" }];
    const request = {
      model: "gemini-3.1-pro",
      conversationId: "gemini-tool-continuation",
      credentials: { connectionId: "gemini-test-connection", apiKey: "test-cookie" },
      stream: false,
      body: { messages, tools: [GET_WEATHER_TOOL] },
    };
    const first = await executor.execute(request);
    assert.equal(first.response.status, 200);
    const firstBody = await first.response.json();
    const assistant = firstBody.choices[0].message;
    const call = assistant.tool_calls[0];

    const continuation = {
      ...request,
      body: {
        ...request.body,
        messages: [
          ...messages,
          assistant,
          { role: "tool", content: "Clear skies", tool_call_id: call.id },
        ],
      },
    };
    const second = await executor.execute(continuation);
    assert.equal(second.response.status, 200);
    assert.deepEqual(navigations, [
      "https://gemini.google.com/app",
      "https://gemini.google.com/app/ce5a123456789abc",
    ]);
    assert.match(prompt.value, /Clear skies/);
    assert.doesNotMatch(prompt.value, /Get the latest forecast for Berlin/);

    // The same head cannot be appended to twice by competing successors.
    const fork = await executor.execute(continuation);
    assert.equal(fork.response.status, 200);
    assert.equal(navigations.at(-1), "https://gemini.google.com/app");
    assert.match(prompt.value, /Get the latest forecast for Berlin/);
  });
});

test("Task Mode rejects missing, unconfirmed, or lost selection before typing", async () => {
  for (const state of ["missing", "unconfirmed", "lost"] as const) {
    await withMockedGeminiBrowser(
      "should not be reached",
      async (_prompt, calls) => {
        const { response } = await new GeminiWebExecutor({ taskMode: true }).execute({
          model: "gemini-3.1-pro",
          body: { messages: [{ role: "user", content: "hello" }] },
          stream: false,
          credentials: { apiKey: "test-cookie" },
          signal: AbortSignal.timeout(10000),
          log: null,
        });
        assert.equal(response.status, 400, state);
        assert.equal((await response.json()).error.code, "unsupported_control_for_provider");
        assert.deepEqual(calls, [], state);
      },
      state
    );
  }
});

test("#7286: no-tool passthrough regression — unchanged prompt derivation + response shape when tools absent", async () => {
  await withMockedGeminiBrowser("Just chatting, no tools here.", async (typedPrompt) => {
    const executor = new GeminiWebExecutor();
    const result = await executor.execute({
      model: "gemini-3.1-pro",
      body: {
        messages: [{ role: "user", content: "hello there" }],
        stream: false,
      },
      stream: false,
      credentials: { apiKey: "test-cookie" },
      signal: AbortSignal.timeout(10000),
      log: null,
    });

    // Old behavior: the prompt typed into the UI is exactly the last user
    // message — no tool contract prepended.
    assert.equal(typedPrompt.value, "hello there");

    assert.equal(result.response.status, 200);
    const json = (await result.response.json()) as ChatCompletionLike;
    const choice = json.choices[0];
    assert.equal(choice.message.content, "Just chatting, no tools here.");
    assert.equal(choice.message.tool_calls, undefined);
    assert.equal(choice.finish_reason, "stop");
  });
});

test("#13380: the Playwright input uses an atomic insertText, not the per-keystroke type()", async () => {
  await withMockedGeminiBrowser("ok", async (typedPrompt, calls) => {
    const executor = new GeminiWebExecutor();
    const result = await executor.execute({
      model: "gemini-3.1-pro",
      body: {
        messages: [{ role: "user", content: "multi\nline\nprompt" }],
        stream: false,
      },
      stream: false,
      credentials: { apiKey: "test-cookie" },
      signal: AbortSignal.timeout(10000),
      log: null,
    });

    assert.equal(result.response.status, 200);
    assert.equal(typedPrompt.value, "multi\nline\nprompt");
    // insertText dispatches one atomic `input` event instead of per-character
    // keydown/keypress/keyup, so an embedded "\n" cannot fire the composer's
    // Enter-submits handler ahead of the executor's own explicit Enter below.
    assert.ok(!calls.includes("type"), "must not use the per-keystroke type() input path");
    assert.deepEqual(calls, ["insertText", "press"], "insertText once, then Enter exactly once");
  });
});
