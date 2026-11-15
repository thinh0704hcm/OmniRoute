import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-advisor-core-"));
process.env.DATA_DIR = directory;
const core = await import("../../src/lib/db/core.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const originalFetch = globalThis.fetch;

test.after(async () => {
  const { waitForCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  await waitForCallLogSaves(10_000);
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

for (const stream of [false, true]) {
  test(`Advisor emulation resumes the main provider and preserves stream=${stream}`, async () => {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      assert.equal(body.stream, false, "emulation buffers each provider leg");
      const resumed = (body.messages as { role: string }[]).some((m) => m.role === "tool");
      return Response.json({
        id: "chatcmpl-advisor-fixture",
        object: "chat.completion",
        model: "gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: resumed
              ? { role: "assistant", content: "Migration reviewed." }
              : {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "advisor-core-call",
                      type: "function",
                      function: { name: "advisor", arguments: "{}" },
                    },
                  ],
                },
            finish_reason: resumed ? "stop" : "tool_calls",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      });
    };
    const body = {
      model: "openai/gpt-4o-mini",
      max_tokens: 128,
      stream,
      tools: [{ type: "advisor_20260301", name: "advisor", model: "openai/gpt-4o" }],
      messages: [{ role: "user", content: "Review this migration." }],
    };
    const before = structuredClone(body);
    const advisors: string[] = [];
    const result = await handleChatCore({
      body,
      modelInfo: { provider: "openai", model: "gpt-4o-mini" },
      credentials: { apiKey: "advisor-fixture-key", providerSpecificData: {} },
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: new Headers({ accept: stream ? "text/event-stream" : "application/json" }),
      },
      runAdvisorModel: async (model, advisorBody) => {
        advisors.push(model);
        assert.equal(advisorBody.tools, undefined);
        return Response.json({ content: [{ type: "text", text: "Keep the index." }] });
      },
    });
    const text = await result.response.text();
    assert.equal(result.success, true, text);
    assert.equal(sent.length, 2);
    assert.deepEqual(advisors, ["openai/gpt-4o"]);
    assert.match(text, /Migration reviewed/);
    assert.equal(
      result.response.headers.get("content-type")?.includes("text/event-stream"),
      stream
    );
    assert.deepEqual(body, before, "fallbacks retain the client's original request");
  });
}
