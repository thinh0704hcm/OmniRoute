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
