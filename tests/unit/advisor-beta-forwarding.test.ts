import assert from "node:assert/strict";
import test from "node:test";
import { mergeClientAnthropicBeta } from "../../open-sse/config/anthropicHeaders.ts";

const beta = "advisor-tool-2026-03-01";

test("negotiated Advisor beta follows its native server tool", () => {
  const body = { tools: [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" }] };
  for (const requestBody of [body, JSON.stringify(body)]) {
    assert.equal(
      mergeClientAnthropicBeta("", beta, undefined, "claude-opus-5-5", requestBody),
      beta
    );
  }
  assert.equal(mergeClientAnthropicBeta("", beta), beta);
});

test("emulated and absent Advisor tools do not forward the native beta", () => {
  for (const body of [
    {},
    { tools: [{ name: "advisor", input_schema: { type: "object" } }] },
    "{",
  ]) {
    assert.equal(mergeClientAnthropicBeta("", beta, undefined, "gpt-4o", body), "");
  }
  assert.equal(mergeClientAnthropicBeta("", "", undefined, "claude-opus-5-5", {}), "");
});

test("Advisor beta negotiation preserves case-insensitive deduplication", () => {
  assert.equal(mergeClientAnthropicBeta(beta.toUpperCase(), beta), beta.toUpperCase());
});

test("Advisor beta follows tools inherited by a thread continuation", () => {
  const body = { thread: { type: "continue", previous_message_id: "msg_advisor" } };
  for (const requestBody of [body, JSON.stringify(body)]) {
    assert.equal(
      mergeClientAnthropicBeta("", beta, undefined, "claude-sonnet-5-5", requestBody),
      beta
    );
    assert.equal(mergeClientAnthropicBeta("", "", undefined, "claude-sonnet-5-5", requestBody), "");
  }
});

test("only a valid continuation with omitted tools can inherit the Advisor beta", () => {
  for (const body of [
    { thread: { type: "create" } },
    { thread: { type: "continue" } },
    { thread: { type: "continue", previous_message_id: " " } },
    { thread: { type: "continue", previous_message_id: 1 } },
    { thread: [] },
    { thread: null },
    { thread: "continue" },
    { thread: { type: "continue", previous_message_id: "msg_advisor" }, tools: [] },
    {
      thread: { type: "continue", previous_message_id: "msg_advisor" },
      tools: [{ name: "advisor", input_schema: { type: "object" } }],
    },
  ]) {
    for (const requestBody of [body, JSON.stringify(body)]) {
      assert.equal(
        mergeClientAnthropicBeta("", beta, undefined, "claude-sonnet-5-5", requestBody),
        ""
      );
    }
  }
});
