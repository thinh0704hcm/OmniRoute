import {
  webConversationCaller,
  WebConversationHeads,
} from "../../../../utils/webConversationHeads.ts";
import { namespacedToolName, type CodexMessage, type CodexParsedRequest } from "../../types";
import { chatGptConversationKey } from "./conversation-key";

const heads = new WebConversationHeads(webConversationHeadStore("chatgpt-web-codex"));

export function chatGptWebConversation(
  parsed: CodexParsedRequest,
  scope: string,
  headers: Headers
) {
  if (parsed._compactionRequest) return undefined;
  const key = chatGptConversationKey(
    parsed,
    JSON.stringify([scope, webConversationCaller(headers), parsed.context.systemPrompt])
  );
  if (!key) return undefined;

  const messages: unknown[] = [];
  const offsets: number[] = [];
  for (const [index, message] of parsed.context.messages.entries()) {
    const canonical = chatGptConversationMessage(message);
    if (canonical === undefined) continue;
    messages.push(canonical);
    offsets.push(index);
  }
  const turn = heads.turn(key, messages, (index) => {
    const { role } = parsed.context.messages[offsets[index]];
    return (
      role === "user" || role === "toolResult" || role === "developer" || role === "agentMessage"
    );
  });
  const resume = turn.resume;
  return {
    resume,
    input: resume
      ? {
          ...parsed,
          context: {
            ...parsed.context,
            messages: parsed.context.messages.slice(offsets[resume.consumed]),
          },
        }
      : parsed,
    remember: turn.remember,
  };
}

function chatGptConversationMessage(message: CodexMessage): unknown {
  if (message.role === "assistant") {
    if (message.phase === "commentary") return undefined;
    const text = message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const calls = message.content.flatMap((part) =>
      part.type === "toolCall"
        ? [
            {
              id: part.id,
              name: namespacedToolName(part.namespace, part.name),
              arguments: part.arguments,
            },
          ]
        : []
    );
    return text || calls.length ? { role: "assistant", text, calls } : undefined;
  }

  const { timestamp: _timestamp, ...content } = message;
  return content;
}
import { webConversationHeadStore } from "../../../../../src/lib/db/webConversationHeads.ts";
