import { getRequestedToolNames } from "../translator/webTools.ts";

export interface WebFunctionCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface WebTokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

export function webRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read explicit upstream counts. A missing field never becomes a zero-token observation. */
export function readWebTokenUsage(value: unknown): WebTokenUsage | undefined {
  const source = webRecord(value);
  const prompt = source?.prompt_tokens ?? source?.input_tokens ?? source?.promptTokenCount;
  const completion =
    source?.completion_tokens ?? source?.output_tokens ?? source?.candidatesTokenCount;
  const total = source?.total_tokens ?? source?.totalTokenCount;
  if (!tokenCount(prompt) || !tokenCount(completion)) return undefined;
  const cached =
    webRecord(source?.prompt_tokens_details)?.cached_tokens ??
    webRecord(source?.input_tokens_details)?.cached_tokens ??
    source?.cachedContentTokenCount;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: tokenCount(total) ? total : prompt + completion,
    ...(tokenCount(cached) && cached <= prompt
      ? { prompt_tokens_details: { cached_tokens: cached } }
      : {}),
  };
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function filterWebFunctionCalls(calls: WebFunctionCall[] | undefined, tools: unknown) {
  const allowed = new Set(getRequestedToolNames(tools).map((tool) => tool.original));
  const seen = new Set<string>();
  return (
    calls?.filter((call) => {
      if (!allowed.has(call.function.name) || seen.has(call.id)) return false;
      try {
        if (!webRecord(JSON.parse(call.function.arguments))) return false;
      } catch {
        return false;
      }
      seen.add(call.id);
      return true;
    }) ?? []
  );
}
