import type { Page } from "playwright-core";

import { insertPlainTextIntoComposer } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/composer-edit.ts";
import { compileChatGptWebPrompt } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/prompt.ts";
import { createChatGptTextTools } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/text-tools.ts";
import { parseRequest } from "../../open-sse/vendor/codex-chatgpt-web/responses/parser.ts";
import { END, probeCodexComposer, START } from "./codex-web-composer-probe.mjs";

// From the existing canary harness, start with a fresh selected Codex conversation.
// Import this file with node --import tsx/esm, then log probeCodexGatewayComposer(page).
// The optional body is for a synthetic Responses fixture only.
export async function probeCodexGatewayComposer(page: Page, body?: Record<string, unknown>) {
  const input = [
    START,
    "Reply with exactly CANARY_READY. Do not use tools.",
    ...Array.from(
      { length: 44 },
      (_, index) => `Fixture ${index + 1}: preserve \`literal code\` and **formatting**.`
    ),
    END,
  ].join("\n");
  // The Codex Web executor uses this internal accounting model and effort for Sol turns.
  const parsed = parseRequest({
    input,
    ...body,
    model: "gpt-5.6-sol",
    reasoning: { effort: "low" },
  });
  const compiled = compileChatGptWebPrompt(
    parsed,
    { solAvailable: true, proAvailable: false, localToolsEnabled: false },
    undefined,
    { textToolPrompt: createChatGptTextTools(parsed)?.prompt }
  );
  return probeCodexComposer(page, compiled.text, insertPlainTextIntoComposer);
}
