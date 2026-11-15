import assert from "node:assert/strict";
import test from "node:test";
import type { NonStreamingProviderLegResult } from "../../src/lib/skills/toolLoopTypes.ts";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.ts";
import { claudeToGeminiRequest } from "../../open-sse/translator/request/claude-to-gemini.ts";
import { applyServerOwnedToolLoopIfNeeded } from "../../open-sse/handlers/chatCore/serverOwnedToolLoopWire.ts";
import * as advisorTools from "../../open-sse/handlers/chatCore/claudeAdvisorTool.ts";

function leg(response: Record<string, unknown>, index = 0): NonStreamingProviderLegResult {
  return {
    kind: "ok",
    response,
    responseForMemoryExtraction: response,
    providerBody: {},
    providerRequest: {},
    usage: null,
    responsePayloadFormat: "claude",
    looksLikeSSE: false,
    connectionId: "connection-main",
    headers: new Headers(),
    receipt: {
      index,
      connectionId: "connection-main",
      provider: "openai",
      model: "gpt-4o",
      startedAt: "2026-11-15T00:00:00.000Z",
      endedAt: "2026-11-15T00:00:00.000Z",
      latencyMs: 0,
      httpStatus: 200,
      errorType: null,
      usage: null,
      serviceTier: null,
      computedCostUsd: null,
      toolCalls: [],
      termination: "tool_calls",
      clientVisible: true,
    },
  };
}

const advisor = { type: "advisor_20260301", name: "advisor", model: "openai/gpt-4o" };
const sourceBody = {
  model: "openai/gpt-4o-mini",
  max_tokens: 128,
  tools: [advisor],
  messages: [{ role: "user", content: "Review this migration plan." }],
};
const advisorCall = { type: "tool_use", id: "advisor-call", name: "advisor", input: {} };
const finalResponse = { content: [{ type: "text", text: "Migration plan revised." }] };

function loopInput() {
  return {
    enabled: true,
    stream: false,
    isResponsesEndpoint: false,
    sourceFormat: "claude",
    initialLeg: leg({ content: [advisorCall], stop_reason: "tool_use" }),
    sourceBody,
    skillsModelId: "openai/gpt-4o-mini",
    executionContext: {
      apiKeyId: "advisor-test-key",
      sessionId: "advisor-test-session",
      requestId: "advisor-test-request",
      builtinToolNames: [],
      executionFenceEnabled: true,
      provider: "openai",
      model: "gpt-4o-mini",
    },
    followUpLeg: async () => leg(finalResponse, 1),
    logReceipt() {},
    advisorModel: advisor.model,
    runAdvisorModel: async () =>
      Response.json({ content: [{ type: "text", text: "Keep the index." }] }),
  };
}

test("configured Advisor becomes an OpenAI function without leaking its native fields", () => {
  const converted = claudeToOpenAIRequest("gpt-4o", sourceBody, false);
  assert.deepEqual(converted.tools, [
    {
      type: "function",
      function: {
        name: "advisor",
        description: "",
        parameters: { type: "object", properties: {} },
      },
    },
  ]);
});

test("unconfigured Advisor declarations are removed on OpenAI and Gemini transports", () => {
  const body = { ...sourceBody, tools: [{ type: "advisor_20260301", name: "advisor" }] };
  assert.equal(claudeToOpenAIRequest("gpt-4o", body, false).tools, undefined);
  assert.equal(claudeToGeminiRequest("gemini-4-argon", body, false).tools, undefined);
});

test("configured Advisor is callable on Gemini without its Anthropic tool model", () => {
  const converted = claudeToGeminiRequest("gemini-4-argon", sourceBody, false);
  const declaration = converted.tools[0].functionDeclarations[0];
  assert.equal(declaration.name, "advisor");
  assert.equal(declaration.model, undefined);
  assert.equal(declaration.parameters.type, "object");
});

test("native Anthropic and compatible providers bypass Advisor emulation", () => {
  for (const provider of ["claude", "anthropic", "anthropic-compatible-relay"]) {
    assert.equal(advisorTools.isNativeAdvisorProvider(provider), true, provider);
  }
  for (const provider of ["openai", "gemini", "antigravity", "glm"]) {
    assert.equal(advisorTools.isNativeAdvisorProvider(provider), false, provider);
  }
});

test("Advisor executes through the existing tool loop and returns a tool_result", async () => {
  const routed: unknown[] = [];
  const followUps: Record<string, unknown>[] = [];
  const original = structuredClone(sourceBody);
  const result = await applyServerOwnedToolLoopIfNeeded({
    ...loopInput(),
    runAdvisorModel: async (model: string, body: Record<string, unknown>) => {
      routed.push({ model, body });
      return Response.json({ content: [{ type: "text", text: "Keep the index." }] });
    },
    followUpLeg: async (body) => {
      followUps.push(body);
      return leg(finalResponse, 1);
    },
  });
  assert.deepEqual(routed, [
    {
      model: advisor.model,
      body: { model: advisor.model, max_tokens: 128, messages: sourceBody.messages, stream: false },
    },
  ]);
  assert.equal(followUps.length, 1);
  assert.deepEqual(followUps[0].messages, [
    ...sourceBody.messages,
    { role: "assistant", content: [advisorCall] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: advisorCall.id, content: '"Keep the index."' }],
    },
  ]);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.equal(result.leg.response, finalResponse);
  assert.deepEqual(sourceBody, original, "fallback requests keep their original body");
});

test("failed Advisor route cancels its response and resumes with unavailable text", async () => {
  const warnings: string[] = [];
  const followUps: Record<string, unknown>[] = [];
  let cancelled = false;
  const result = await applyServerOwnedToolLoopIfNeeded({
    ...loopInput(),
    runAdvisorModel: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 }
      ),
    followUpLeg: async (body) => {
      followUps.push(body);
      return leg(finalResponse, 1);
    },
    log: { warn: (_tag: string, message: string) => warnings.push(message) },
  });
  assert.equal(result.kind, "ok");
  assert.equal(cancelled, true);
  assert.equal(followUps.length, 1);
  assert.match(JSON.stringify(followUps[0].messages), /Advisor unavailable/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unavailable \(503\)/);
});

test("throwing Advisor route reports unavailable without exposing its failure", async () => {
  const warnings: string[] = [];
  const result = await applyServerOwnedToolLoopIfNeeded({
    ...loopInput(),
    runAdvisorModel: async () => {
      throw new Error("private-upstream-detail");
    },
    log: { warn: (_tag: string, message: string) => warnings.push(message) },
  });
  assert.equal(result.kind, "ok");
  assert.equal(warnings.length, 1);
  assert.equal(warnings.join().includes("private-upstream-detail"), false);
});

test("a disabled execution fence cannot be re-enabled by an Advisor declaration", async () => {
  let ran = false;
  const result = await applyServerOwnedToolLoopIfNeeded({
    ...loopInput(),
    enabled: false,
    runAdvisorModel: async () => {
      ran = true;
      return Response.json({});
    },
  });
  assert.equal(result.kind, "skip");
  assert.equal(ran, false);
});
