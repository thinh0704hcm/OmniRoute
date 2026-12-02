/**
 * Pure, read-only quota and limit parsing for browser-based web session providers
 * (chatgpt-web, chatgpt-web-codex, gemini-web).
 *
 * Ported & adapted from autonomous-wt-supporting-modules/lib/sess-quota.mjs.
 */
import { parseProseRetryDelayMs } from "./proseRetryDelay.ts";
export const WEB_QUOTA_HARD_LIMIT_RE =
  /(?:out of (?:Codex|Work)[^\n]*usage|reached (?:your|the) (?:(?:daily|monthly|hourly|message|prompt|usage|quota|rate)\s+)*(?:limit|quota)\b|(?:usage limit|rate limit|quota) (?:has been )?(?:reached|exceeded|exhausted)\b|too many requests|making requests too quickly|you(?:['’]ve| have) hit your limit|太多要求|太多请求|リクエストが多すぎます)/i;
export const WEB_QUOTA_SIGN_IN_RE = /(?:sign[\s_-]?in|log[\s_-]?in|auth0|auth\/login|đăng nhập)/i;
export interface WebQuotaNoticeResult {
  status: "available" | "exhausted" | "needs_login" | "unknown";
  matchedText?: string;
  retryAfterMs?: number | null;
}

export function parseWebQuotaRetryDelayMs(text: string): number | null {
  const proseDelayMs = parseProseRetryDelayMs(text);
  if (proseDelayMs != null) return proseDelayMs;

  // The browser worker also emits this relative retry format in quota errors.
  const match = /\btry\s+again\s+in\s+(\d+)\s+seconds?\b/i.exec(text);
  if (!match) return null;
  const delayMs = Number(match[1]) * 1_000;
  return Number.isSafeInteger(delayMs) ? delayMs : null;
}

/**
 * Parse web provider error notices, dialog texts, or body text for rate-limit / quota states.
 */
export function parseWebQuotaNotice(text: string | null | undefined): WebQuotaNoticeResult {
  if (!text || typeof text !== "string") {
    return { status: "unknown" };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { status: "unknown" };
  }
  const limitMatch = trimmed.match(WEB_QUOTA_HARD_LIMIT_RE);
  if (limitMatch) {
    const retryAfterMs = parseWebQuotaRetryDelayMs(trimmed);
    return {
      status: "exhausted",
      matchedText: limitMatch[0],
      retryAfterMs,
    };
  }
  if (WEB_QUOTA_SIGN_IN_RE.test(trimmed)) {
    return {
      status: "needs_login",
      matchedText: trimmed.slice(0, 200),
    };
  }
  return { status: "unknown" };
}
