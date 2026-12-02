import { randomUUID } from "node:crypto";
import {
  readWebTokenUsage,
  webRecord,
  type WebFunctionCall,
  type WebTokenUsage,
} from "../../utils/webTurnMetadata.ts";

interface GeminiStreamTurn {
  text: string;
  calls: WebFunctionCall[];
  usage?: WebTokenUsage;
  /** Numbers found next to a BardErrorInfo block: Gemini returned an error instead of an answer. */
  bardErrorCodes?: number[];
  /** The whole answer is one of Gemini's canned error replies. */
  errorReply?: boolean;
}

// Gemini's canned error replies, matched exactly so answers that only mention an error are
// kept. Its "I'm having a hard time fulfilling your request" wording is left out on purpose:
// Gemini also uses it for genuine refusals.
const GEMINI_ERROR_REPLIES = new Set([
  "I seem to be encountering an error. Can I try something else for you?",
  "I encountered an error doing what you asked. Could you try again?",
  "Something went wrong. Please try again.",
  "Sorry, something went wrong. Please try your request again.",
  "Something went wrong.",
]);

export function isGeminiErrorReply(text: string): boolean {
  return GEMINI_ERROR_REPLIES.has(text.trim());
}

/** Returns the numbers inside the first top-level entry that mentions BardErrorInfo. */
function findBardErrorCodes(frame: unknown): number[] | undefined {
  if (!Array.isArray(frame)) return undefined;
  for (const entry of frame) {
    const codes: number[] = [];
    let found = false;
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (typeof value === "string" && value.includes("BardErrorInfo")) found = true;
      else if (typeof value === "number") codes.push(value);
    };
    walk(entry);
    if (found) return codes;
  }
  return undefined;
}

/** StreamGenerate frames are cumulative. Only explicit structured parts can carry function calls. */
export function parseGeminiStreamTurn(raw: string, readMetadata = false): GeminiStreamTurn {
  const turn: GeminiStreamTurn = { text: "", calls: [] };
  for (const line of raw.split("\n")) {
    if (!line.includes("wrb.fr")) continue;
    try {
      const frame = JSON.parse(line);
      if (line.includes("BardErrorInfo")) {
        const codes = findBardErrorCodes(frame);
        if (codes) turn.bardErrorCodes ??= codes;
      }
      const payload = frame?.[0]?.[0] === "wrb.fr" ? frame[0][2] : undefined;
      if (typeof payload !== "string") continue;
      const body = JSON.parse(payload);
      const candidate = body?.[4]?.[0]?.[1];
      const text = Array.isArray(candidate)
        ? candidate.filter((part: unknown) => typeof part === "string").join("")
        : "";
      if (text) turn.text = text;
      if (!readMetadata) continue;
      const response = webRecord(body);
      const candidates = response?.candidates;
      const content = Array.isArray(candidates)
        ? webRecord(webRecord(candidates[0])?.content)
        : undefined;
      const parts = content?.parts ?? candidate;
      if (Array.isArray(parts)) {
        const calls: WebFunctionCall[] = [];
        const textParts: string[] = [];
        for (const part of parts) {
          const record = webRecord(part);
          if (typeof record?.text === "string") textParts.push(record.text);
          const call = webRecord(record?.functionCall);
          if (
            typeof call?.name !== "string" ||
            !call.name ||
            (call.args !== undefined && !webRecord(call.args))
          )
            continue;
          calls.push({
            id: typeof call.id === "string" && call.id ? call.id : `call_${randomUUID()}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          });
        }
        if (calls.length) turn.calls = calls;
        if (textParts.length) turn.text = textParts.join("");
      }
      turn.usage = readWebTokenUsage(response?.usageMetadata) ?? turn.usage;
    } catch {
      // Ignore malformed frames and preserve the last readable snapshot.
    }
  }
  turn.errorReply = isGeminiErrorReply(turn.text);
  return turn;
}
