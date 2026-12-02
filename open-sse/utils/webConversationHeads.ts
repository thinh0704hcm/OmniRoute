import { createHash } from "node:crypto";

const MAX_HEADS = 512;
const HEAD_TTL_MS = 24 * 60 * 60 * 1000;
export const CHATGPT_CODEX_LOCAL_CONVERSATION_PATH =
  /^\/local\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/?$/i;

export type WebConversationHead = { url: string; lastTurn?: string; expiresAt: number };

export interface WebConversationHeadStore {
  take(key: string): WebConversationHead | undefined;
  save(key: string, head: WebConversationHead, limit: number): void;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Partition browser threads by the calling API credential without retaining it. */
export function webConversationCaller(headers?: HeadersInit | null): string {
  const client = new Headers(headers ?? {});
  return digest([client.get("authorization"), client.get("x-api-key")]);
}

function prefixDigests(scope: string, messages: readonly unknown[]): string[] {
  const prefixes = [scope];
  for (const message of messages) prefixes.push(digest([prefixes.at(-1), message]));
  return prefixes;
}

/**
 * A thread has one writable head. Taking it consumes it before any I/O, so retries,
 * edits, and competing branches never append to a thread that may have advanced.
 */
export class WebConversationHeads {
  constructor(private readonly heads: WebConversationHeadStore) {}

  turn(scope: string, messages: readonly unknown[], isNewInput: (index: number) => boolean) {
    const prefixes = prefixDigests(digest(scope), messages);
    let resume: { url: string; lastTurn?: string; consumed: number } | undefined;
    for (let index = messages.length - 1; index > 0; index -= 1) {
      if (!isNewInput(index)) break;
      const key = prefixes[index];
      const head = this.heads.take(key);
      if (!head) continue;
      if (head.expiresAt <= Date.now()) continue;
      resume = { url: head.url, lastTurn: head.lastTurn, consumed: index };
      break;
    }

    return {
      resume,
      remember: (url: string, reply: unknown, lastTurn?: string) => {
        const key = digest([prefixes.at(-1), reply]);
        this.heads.save(key, { url, lastTurn, expiresAt: Date.now() + HEAD_TTL_MS }, MAX_HEADS);
      },
    };
  }
}

/** Accept only a conversation URL observed on the expected first-party origin. */
export function webConversationUrl(
  url: string,
  origin: string,
  conversationPath: RegExp
): string | undefined {
  const parsed = URL.parse(url);
  if (parsed?.origin !== origin || !conversationPath.test(parsed.pathname)) return undefined;
  return origin + parsed.pathname;
}
