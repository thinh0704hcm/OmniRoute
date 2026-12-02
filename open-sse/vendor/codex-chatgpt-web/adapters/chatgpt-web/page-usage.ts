import { setTimeout as delay } from "node:timers/promises";
import type { Page, Response } from "playwright-core";

import { readWebTokenUsage, webRecord } from "../../../../utils/webTurnMetadata.ts";
import type { CodexUsage } from "../../types";

const CHATGPT_ORIGIN = "https://chatgpt.com";
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

function terminalUsage(value: unknown): CodexUsage | undefined {
  const frame = webRecord(value);
  const response = frame?.type === "response.completed" ? webRecord(frame.response) : frame;
  const event = webRecord(frame?.v) ?? frame;
  const message = webRecord(event?.message);
  const payload =
    response?.status === "completed" && response.object === "response"
      ? response.usage
      : webRecord(message?.author)?.role === "assistant" &&
          message?.status === "finished_successfully" &&
          message.end_turn === true
        ? webRecord(message.metadata)?.usage
        : undefined;
  const usage = readWebTokenUsage(payload);
  if (!usage) return undefined;
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
  };
}

export function readChatGptPageUsage(body: string): CodexUsage | undefined {
  if (body.length > MAX_CAPTURE_BYTES) return undefined;
  let usage: CodexUsage | undefined;
  const parse = (value: string) => {
    try {
      usage = terminalUsage(JSON.parse(value)) ?? usage;
    } catch {
      // Empty, non-JSON, and partial event payloads have no usable evidence.
    }
  };
  if (body.trimStart().startsWith("{")) parse(body);
  else for (const line of body.split("\n")) if (line.startsWith("data:")) parse(line.slice(5));
  return usage;
}

/** Inspect the final submission on this tab, with no additional outbound request. */
export function captureChatGptPageUsage(page: Page) {
  let result: Promise<CodexUsage | undefined> | undefined;
  const observe = (response: Response) => {
    const target = URL.parse(response.url());
    const headers = response.headers();
    if (
      result ||
      !response.ok() ||
      target?.origin !== CHATGPT_ORIGIN ||
      !/^\/backend-api\/(?:f\/)?conversation\/?$/.test(target.pathname) ||
      response.request().method() !== "POST" ||
      !/^(?:text\/event-stream|application\/json)\b/i.test(headers["content-type"] ?? "") ||
      Number(headers["content-length"]) > MAX_CAPTURE_BYTES
    )
      return;
    result = response
      .text()
      .then(readChatGptPageUsage)
      .catch(() => undefined);
  };
  page.on("response", observe);
  return {
    read: () => result && Promise.race([result, delay(500).then(() => undefined)]),
    dispose: () => page.off("response", observe),
  };
}
