// Claude Code's message-threads beta sends a delta body with a top-level `thread` object. Only
// Anthropic holds the thread state. A translated route would drop the task, the system prompt
// and the earlier turns, so it answers 400 invalid_request_error and the client resends the
// full conversation. Native Anthropic targets keep the field.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-claude-thread-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

type Json = Record<string, unknown>;

const originalFetch = globalThis.fetch;

test.after(async () => {
  globalThis.fetch = originalFetch;
  const { waitForCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  await waitForCallLogSaves(10_000);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function threadBody(thread: unknown = { type: "continue", previous_message_id: "msg_1" }): Json {
  return {
    model: "gpt-4o",
    max_tokens: 64,
    stream: false,
    thread,
    messages: [{ role: "user", content: "and then?" }],
  };
}

function translate(target: string, provider: string, body: Json) {
  return translateRequest(FORMATS.CLAUDE, target, "gpt-4o", body, false, null, provider) as Json;
}

test("Claude -> OpenAI translation rejects a message-thread request with a 400", () => {
  assert.throws(
    () => translate(FORMATS.OPENAI, "openai", threadBody()),
    (error: Error & { statusCode?: number; errorType?: string; details?: Json }) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.errorType, "invalid_request_error");
      assert.equal(error.details?.error_code, "thread_unsupported_request");
      return true;
    }
  );
});

test("Claude -> Claude gateway that is not Anthropic rejects a message-thread request too", () => {
  assert.throws(
    () => translate(FORMATS.CLAUDE, "kimi-coding", threadBody()),
    (error: Error & { statusCode?: number }) => error.statusCode === 400
  );
});

test("a native Anthropic target does not reject a message-thread request", () => {
  for (const provider of ["claude", "anthropic", "anthropic-compatible-acme"]) {
    assert.doesNotThrow(() => translate(FORMATS.CLAUDE, provider, threadBody()), provider);
  }
});

test("a body without a thread object is translated as before", () => {
  for (const thread of [undefined, null, "continue", ["continue"]]) {
    const body = threadBody(thread);
    if (thread === undefined) delete body.thread;
    assert.doesNotThrow(() => translate(FORMATS.OPENAI, "openai", body), String(thread));
  }
});

test("only a Claude source is checked: an OpenAI body with a thread field is left alone", () => {
  assert.doesNotThrow(() =>
    translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-4-6", threadBody(), false)
  );
});

test("handleChatCore answers 400 and never calls the upstream for a thread request", async () => {
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const body = threadBody();
  const result = (await handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "openai", model: "gpt-4o", extendedContext: false },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/messages",
      body: structuredClone(body),
      headers: new Headers({
        accept: "application/json",
        "content-type": "application/json",
        "anthropic-beta": "message-threads-2026-08-12",
      }),
    },
    userAgent: "claude-code/2.1.291",
  })) as { success: boolean; status?: number; response?: Response };

  assert.equal(result.success, false);
  assert.equal(result.status, 400);
  const payload = (await result.response!.json()) as {
    error?: { type?: string; details?: { error_code?: string } };
  };
  assert.equal(payload.error?.type, "invalid_request_error");
  // Anthropic SDK clients that opt into continue_unthreaded read this code to resend unthreaded.
  assert.equal(payload.error?.details?.error_code, "thread_unsupported_request");
  assert.equal(fetchCalls, 0, "the upstream must not receive a history-less delta");
});

test("native Claude continuation forwards the Advisor beta for inherited tools", async () => {
  let upstreamBeta = "";
  globalThis.fetch = async (_url, init) => {
    upstreamBeta = new Headers(init?.headers).get("anthropic-beta") ?? "";
    const upstreamBody = JSON.parse(String(init?.body)) as Json;
    assert.equal(upstreamBody.tools, undefined);
    assert.deepEqual(upstreamBody.thread, { type: "continue", previous_message_id: "msg_1" });
    return Response.json({
      id: "msg_advisor_continued",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "Advisor retained." }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 2 },
    });
  };
  const body = { ...threadBody(), model: "claude-sonnet-5.5" };
  const result = await handleChatCore({
    body,
    modelInfo: { provider: "claude", model: "claude-sonnet-5-5" },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/messages",
      body,
      headers: new Headers({
        "user-agent": "claude-cli/2.1.325 (external, cli)",
        "anthropic-beta": "advisor-tool-2026-03-01,message-threads-2026-08-12",
      }),
    },
  });
  assert.equal(result.success, true, await result.response.text());
  assert.ok(upstreamBeta.split(",").includes("advisor-tool-2026-03-01"));
  assert.ok(upstreamBeta.split(",").includes("message-threads-2026-08-12"));
});

test("native threaded requests keep the same negotiated beta set when inherited fields disappear", async () => {
  const captured: string[] = [];
  globalThis.fetch = async (_url, init) => {
    captured.push(new Headers(init?.headers).get("anthropic-beta") ?? "");
    return Response.json({
      id: "msg_thread",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 2, output_tokens: 1 },
    });
  };
  for (const fields of [
    {
      system: "You are a coding assistant.",
      tools: [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" }],
      speed: "standard",
    },
    { system: "You are a coding assistant.", tools: [] },
    {},
  ]) {
    for (const thread of [{ type: "create" }, { type: "continue", previous_message_id: "msg_1" }]) {
      const body = {
        model: "claude-sonnet-5-5",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "OK" }],
        ...(thread.type === "create" ? fields : {}),
        thread,
      };
      const result = await handleChatCore({
        body,
        modelInfo: { provider: "claude", model: "claude-sonnet-5-5" },
        credentials: { apiKey: "test-key", providerSpecificData: {} },
        log: { debug() {}, info() {}, warn() {}, error() {} },
        clientRawRequest: {
          endpoint: "/v1/messages",
          body,
          headers: new Headers({
            "user-agent": "claude-cli/2.1.325 (external, cli)",
            "anthropic-beta": [
              "claude-code-20250219",
              "message-threads-2026-08-12",
              "advisor-tool-2026-03-01",
              "skills-2025-10-02",
              "fast-mode-2026-02-01",
              "mid-conversation-system-2026-04-07",
              "unknown-client-beta",
            ].join(","),
          }),
        },
      });
      assert.equal(result.success, true, await result.response.text());
    }
  }
  assert.equal(new Set(captured).size, 1, "body shape must not change a thread's beta set");
  assert.ok(captured[0].includes("oauth-2025-04-20"));
  assert.ok(captured[0].includes("advisor-tool-2026-03-01"));
  assert.ok(captured[0].includes("skills-2025-10-02"));
  assert.ok(captured[0].includes("mid-conversation-system-2026-04-07"));
  assert.ok(!captured[0].includes("unknown-client-beta"));
  assert.ok(!captured[0].includes("advanced-tool-use-2025-11-20"));
});

test("a translation failure forwards only a public-safe detail code", async () => {
  const { createTranslationFailureResult } =
    await import("../../open-sse/handlers/chatCore/translationFailure.ts");
  const forwarded = createTranslationFailureResult(
    400,
    "no threads here",
    "invalid_request_error",
    "thread_unsupported_request"
  );
  const withCode = (await forwarded.response.json()) as { error: { details?: Json } };
  assert.deepEqual(withCode.error.details, { error_code: "thread_unsupported_request" });

  for (const unsafe of ["has spaces and\nnewline", "x".repeat(200), "not_in_the_public_list"]) {
    const dropped = createTranslationFailureResult(400, "m", "invalid_request_error", unsafe);
    const body = (await dropped.response.json()) as { error: { details?: Json } };
    assert.equal(body.error.details, undefined, unsafe.slice(0, 20));
  }
});

for (const failure of [
  {
    status: 400,
    code: "thread_unsupported_request",
    message:
      "thread: the request does not match the stored Thread for the requested `previous_message_id`; differing field(s): anthropic-beta. These fields must stay the same across a Thread's turns.",
  },
  {
    status: 404,
    code: "thread_not_found",
    message:
      "No thread state was found for the requested `previous_message_id`. Replay the full conversation to start a new Thread.",
  },
  {
    status: 400,
    code: "thread_unsupported_request",
    message:
      "thread: the request does not match the stored Thread for the requested `previous_message_id`; differing field(s): system.",
  },
]) {
  for (const stream of [false, true]) {
    test(`${failure.code} asks Claude Code to replay full history (stream=${stream})`, async () => {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message: failure.message,
            },
          },
          { status: failure.status }
        );
      };
      const body = { ...threadBody(), model: "claude-sonnet-5.5", stream };
      const result = await handleChatCore({
        body,
        modelInfo: { provider: "claude", model: "claude-sonnet-5-5" },
        credentials: { apiKey: "test-key", providerSpecificData: {} },
        log: { debug() {}, info() {}, warn() {}, error() {} },
        clientRawRequest: {
          endpoint: "/v1/messages",
          body,
          headers: new Headers({
            "user-agent": "claude-cli/2.1.325 (external, cli)",
            "anthropic-beta": "advisor-tool-2026-03-01,message-threads-2026-08-12",
          }),
        },
      });
      assert.equal(calls, 1, "a thread mismatch must not rotate or retry the account");
      assert.equal(result.response.status, failure.status);
      assert.match(result.response.headers.get("content-type") ?? "", /application\/json/);
      const payload = await result.response.json();
      assert.equal(payload.error.type, "invalid_request_error");
      assert.equal(payload.error.details.error_code, failure.code);
    });
  }
}
