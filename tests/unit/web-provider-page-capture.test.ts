import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import "../_setup/isolateDataDir.ts";
import type { ExecuteInput } from "../../open-sse/executors/base.ts";
import { streamGeminiTask } from "../../open-sse/executors/gemini-web/taskStream.ts";
import { parseGeminiTaskUsage } from "../../open-sse/services/usage/geminiWebTask.ts";
import { readChatGptPageUsage } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/page-usage.ts";
import { WebConversationHeads } from "../../open-sse/utils/webConversationHeads.ts";
import { buildWebCompletionResponse } from "../../open-sse/utils/webCompletionResponse.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";
import { webConversationHeadStore } from "../../src/lib/db/webConversationHeads.ts";

test.after(() => resetDbInstance());

const input: ExecuteInput = { stream: true, body: {}, model: "gemini-4-neon", credentials: {} };
const responseFrom = (value: Awaited<ReturnType<typeof streamGeminiTask>>) =>
  value instanceof Response ? value : value.response;

test("Gemini usage reads only displayed plan, percentages, and resets", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const usage = parseGeminiTaskUsage(
    [
      "Usage limits",
      "Your plan",
      "Google AI Pro",
      "5-hour usage",
      "21% used",
      "Resets in 1h 32m",
      "Weekly limit",
      "65% remaining",
      "Refreshes in 2d 3h",
    ].join("\n"),
    now
  );
  assert.equal(usage.plan, "Google AI Pro");
  assert.equal(usage.quotas.five_hour.remainingPercentage, 79);
  assert.equal(usage.quotas.five_hour.resetAt, "2026-11-28T13:32:00.000Z");
  assert.equal(usage.quotas.weekly.remainingPercentage, 65);
  assert.equal(usage.quotas.weekly.resetAt, "2026-11-30T15:00:00.000Z");
  assert.deepEqual(parseGeminiTaskUsage("Upgrade to Google AI Ultra\nWeekly limit\nUnknown"), {
    quotas: {},
  });
});

test("Codex captures only explicit completed usage and preserves measured cache reads", () => {
  const usage = {
    input_tokens: 510,
    output_tokens: 21,
    total_tokens: 531,
    input_tokens_details: { cached_tokens: 256 },
  };
  const frame = (status: string) => ({
    type: "response.completed",
    response: { object: "response", status, usage },
  });
  assert.equal(readChatGptPageUsage(JSON.stringify(frame("in_progress"))), undefined);
  assert.equal(readChatGptPageUsage(JSON.stringify({ usage })), undefined);
  assert.deepEqual(
    readChatGptPageUsage(`data: ${JSON.stringify(frame("completed"))}\n\ndata: [DONE]`),
    {
      inputTokens: 510,
      outputTokens: 21,
      totalTokens: 531,
      cachedInputTokens: 256,
    }
  );
});

test("Gemini emits stable text before the final browser result and appends the tail once", async () => {
  const complete = Promise.withResolvers<void>();
  const final = "First stable Gemini sentence with the final words.";
  const response = responseFrom(
    await streamGeminiTask(input, async (_request, capture) => {
      capture.observe("First stable Gemini sentence");
      capture.observe("First stable Gemini sentence with");
      await complete.promise;
      return buildWebCompletionResponse(input.model, { text: final }, true, {
        id: capture.id,
        created: capture.created,
        streamedText: capture.text,
        parseTextTools: false,
      });
    })
  );
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = decoder.decode((await reader.read()).value);
  assert.match(first, /First stable Gemini/);
  assert.doesNotMatch(first, /finish_reason":"stop/);
  complete.resolve();
  let wire = first;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    wire += decoder.decode(part.value);
  }
  const events = wire
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
  assert.equal(new Set(events.map((event) => event.id)).size, 1);
  assert.equal(events.map((event) => event.choices[0]?.delta.content || "").join(""), final);
  assert.match(wire, /data: \[DONE\]/);
});

test("cancelling the Gemini stream aborts only its browser turn", async () => {
  const ended = Promise.withResolvers<void>();
  const response = responseFrom(
    await streamGeminiTask(input, async (request, capture) => {
      capture.observe("First stable Gemini sentence");
      capture.observe("First stable Gemini sentence with");
      await new Promise<void>((resolve) =>
        request.signal!.addEventListener("abort", () => resolve(), { once: true })
      );
      ended.resolve();
      return new Response(null, { status: 499 });
    })
  );
  await response.body!.cancel();
  await ended.promise;
});

for (const provider of ["chatgpt-web-codex", "gemini-web-task"] as const) {
  test(`${provider} persists five isolated conversation heads and takes each only once`, () => {
    const root = randomUUID();
    const start = new WebConversationHeads(webConversationHeadStore(provider));
    const resume = new WebConversationHeads(webConversationHeadStore(provider));
    const origin =
      provider === "chatgpt-web-codex" ? "https://chatgpt.com/c" : "https://gemini.google.com/app";
    for (let i = 0; i < 5; i++) {
      start.turn(root + i, ["same prompt"], () => true).remember(`${origin}/${i}`, "same reply");
    }
    for (let i = 0; i < 5; i++) {
      const next = ["same prompt", "same reply", "next user turn"];
      assert.equal(
        resume.turn(root + i, next, (index) => index === 2).resume?.url,
        `${origin}/${i}`
      );
      assert.equal(start.turn(root + i, next, (index) => index === 2).resume, undefined);
    }
  });
}
