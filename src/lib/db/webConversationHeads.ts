import {
  CHATGPT_CODEX_LOCAL_CONVERSATION_PATH,
  type WebConversationHead,
  type WebConversationHeadStore,
} from "../../../open-sse/utils/webConversationHeads.ts";
import { getDbInstance } from "./core.ts";

export function webConversationHeadStore(
  provider: "chatgpt-web-codex" | "gemini-web-task"
): WebConversationHeadStore {
  const namespace = `webConversationHeads:${provider}`;
  return {
    take(key) {
      try {
        const db = getDbInstance();
        const row = db
          .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ? RETURNING value")
          .get(namespace, key) as { value: string } | undefined;
        if (!row) return undefined;
        const head = JSON.parse(row.value) as WebConversationHead;
        const url = URL.parse(head.url);
        const validUrl =
          provider === "chatgpt-web-codex"
            ? url?.origin === "https://chatgpt.com" &&
              (/^\/c\/[a-z0-9_-]+$/i.test(url.pathname) ||
                CHATGPT_CODEX_LOCAL_CONVERSATION_PATH.test(url.pathname))
            : url?.origin === "https://gemini.google.com" &&
              /^\/app\/[a-z0-9_-]+\/?$/i.test(url.pathname);
        if (!url || !validUrl || url.username || url.password || !Number.isFinite(head.expiresAt)) {
          return undefined;
        }
        return {
          url: url.origin + url.pathname,
          expiresAt: head.expiresAt,
          ...(typeof head.lastTurn === "string" ? { lastTurn: head.lastTurn } : {}),
        };
      } catch {
        // Failed reads always start from the supplied history in a new thread.
        return undefined;
      }
    },
    save(key, head, limit) {
      try {
        const db = getDbInstance();
        db.transaction(() => {
          db.prepare(
            "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)"
          ).run(namespace, key, JSON.stringify(head));
          db.prepare(
            `DELETE FROM key_value
             WHERE namespace = ? AND key NOT IN (
               SELECT key FROM key_value
               WHERE namespace = ? AND json_valid(value)
                 AND json_extract(value, '$.expiresAt') > ?
               ORDER BY json_extract(value, '$.expiresAt') DESC LIMIT ?
             )`
          ).run(namespace, namespace, Date.now(), limit);
        })();
      } catch {
        // A completed browser turn is still deliverable if saving its head fails.
      }
    },
  };
}
