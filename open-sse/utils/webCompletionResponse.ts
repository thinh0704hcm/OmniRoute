import { randomUUID } from "node:crypto";
import { parseToolCallsFromText } from "../translator/webTools.ts";
import type { WebFunctionCall, WebTokenUsage } from "./webTurnMetadata.ts";

export function buildWebCompletionResponse(
  model: string,
  result: { text: string; toolCalls?: WebFunctionCall[]; usage?: WebTokenUsage },
  stream: boolean,
  metadata: {
    id?: string;
    created?: number;
    tools?: unknown[];
    parseTextTools?: boolean;
    streamedText?: string;
  } = {}
): Response {
  const id = metadata.id ?? `chatcmpl-${randomUUID()}`;
  const created = metadata.created ?? Math.floor(Date.now() / 1000);
  const parsed =
    metadata.parseTextTools === false
      ? { content: result.text, toolCalls: null }
      : parseToolCallsFromText(result.text, id, metadata.tools);
  const toolCalls = result.toolCalls?.length ? result.toolCalls : (parsed.toolCalls ?? []);
  const content = result.toolCalls?.length ? result.text : parsed.content;
  if (!stream) {
    return Response.json({
      id,
      object: "chat.completion",
      created,
      model,
      ...(result.usage ? { usage: result.usage } : {}),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: toolCalls.length ? null : content,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: toolCalls.length ? "tool_calls" : "stop",
        },
      ],
    });
  }

  const prefix = metadata.streamedText ?? "";
  const role = prefix
    ? []
    : [
        {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        },
      ];
  const chunks = [
    ...role,
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: toolCalls.length
            ? { tool_calls: toolCalls.map((call, index) => ({ ...call, index })) }
            : { content: content.slice(prefix.length) },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
    },
  ];
  const usageChunk = result.usage
    ? [{ id, object: "chat.completion.chunk", created, model, choices: [], usage: result.usage }]
    : [];
  return new Response(
    [...chunks, ...usageChunk].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }
  );
}
