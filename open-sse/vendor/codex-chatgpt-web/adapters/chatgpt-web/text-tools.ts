import { parseToolCallsFromText, serializeToolsToPrompt } from "../../../../translator/webTools.ts";
import { namespacedToolName, type CodexParsedRequest } from "../../types";
import { ChatGptWebAdapterError } from "./adapter-error";
import type { BrokerToolRequest } from "./turn-broker";

export function createChatGptTextTools(parsed: CodexParsedRequest) {
  const choice = parsed.options.toolChoice;
  if (choice === "none" || parsed._compactionRequest) return undefined;
  const required =
    choice === "required" ||
    (typeof choice === "object" && ("name" in choice || choice.mode === "required"));
  const catalog = new Map(
    (parsed.context.tools ?? []).map((tool) => [
      namespacedToolName(tool.namespace, tool.name),
      tool,
    ])
  );
  if (typeof choice === "object") {
    const allowed = new Set("name" in choice ? [choice.name] : choice.allowedTools);
    for (const name of catalog.keys()) if (!allowed.has(name)) catalog.delete(name);
  }
  if (!catalog.size) {
    if (required) {
      throw new ChatGptWebAdapterError("No requested client tool is available for this turn", {
        status: 400,
        errorType: "invalid_request_error",
        code: "chatgpt_web_tool_choice_unavailable",
        retryable: false,
      });
    }
    return undefined;
  }
  const definitions = Array.from(catalog, ([name, { description, parameters }]) => ({
    type: "function",
    function: { name, description, parameters },
  }));
  const parallel = parsed.options.parallelToolCalls !== false;
  const prompt = [
    serializeToolsToPrompt(definitions, { externalToolProtocol: true }),
    required
      ? "This turn requires a client function request. Use one of the listed functions."
      : "",
    parallel
      ? "For independent functions, use one separate fenced text block for each request."
      : "",
    "Only the functions listed in this turn are available. Once you have the client results you need, answer without repeating those requests.",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    prompt,
    read(answer: string, traceId: string): BrokerToolRequest[] {
      const result = parseToolCallsFromText(answer, `call_${traceId}`, definitions, {
        requireCurrentNonce: true,
      });
      const calls: BrokerToolRequest[] = [];
      for (const call of result.toolCalls ?? []) {
        const tool = catalog.get(call.function.name);
        if (!tool) continue;
        const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        if (tool.freeform && typeof args.input !== "string") continue;
        calls.push({
          callId: call.id,
          wireName: call.function.name,
          freeform: tool.freeform === true,
          ...(tool.freeform ? { input: args.input as string } : { arguments: args }),
        });
        if (!parallel) break;
      }
      if (required && !calls.length) {
        throw new ChatGptWebAdapterError(
          "ChatGPT did not return a valid required client tool call",
          {
            status: 502,
            errorType: "server_error",
            code: "chatgpt_web_tool_call_missing",
            retryable: false,
          }
        );
      }
      return calls;
    },
    replay(calls: BrokerToolRequest[]) {
      return calls.map((call) => {
        return {
          id: call.callId,
          name: call.wireName,
          arguments: call.freeform ? { input: call.input } : call.arguments,
        };
      });
    },
  };
}
