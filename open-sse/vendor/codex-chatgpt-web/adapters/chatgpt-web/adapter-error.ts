/* Adapted from miuuyy/codex-chatgpt-web commit 09877fa21ffdbf20979623ef501046fc02a750d7 (MIT). */
import { stripVTControlCharacters } from "node:util";
import { sanitizeErrorMessage } from "../../../../utils/errorSanitization.ts";

export const CHATGPT_BROWSER_LAUNCH_FAILED = "chatgpt_browser_launch_failed";
export const CHATGPT_BROWSER_LAUNCH_STATUS = 503;

/** A local browser startup failure, with a bounded, sanitized excerpt of Playwright's stderr. */
export class ChatGptBrowserLaunchError extends Error {
  constructor(cause: unknown) {
    const lines =
      typeof cause === "string" || cause instanceof Error
        ? stripVTControlCharacters(cause instanceof Error ? cause.message : cause).split(/\r?\n/)
        : [];
    const reason = sanitizeErrorMessage(lines[0]).slice(0, 400);
    const stderr = lines.flatMap((line) => {
      // Playwright may repeat lines in “N ×” form. Ignore stdout, launch arguments and stack frames.
      const match = /^\s*(?:-\s*|\d+ ×\s*)?\[pid=\d+\]\[err\]\s*(.+)$/.exec(line);
      return match ? [sanitizeErrorMessage(match[1]).slice(0, 384)] : [];
    });
    const excerpt = [...new Set(stderr.filter(Boolean))].slice(-6).join(" | ");
    super(
      ["ChatGPT Web Chromium failed to start", reason, excerpt && `Browser stderr: ${excerpt}`]
        .filter(Boolean)
        .join(". ")
    );
    this.name = "ChatGptBrowserLaunchError";
  }
}

export interface ChatGptWebAdapterErrorOptions {
  status: number;
  errorType: string;
  code: string;
  retryable: boolean;
}

export class ChatGptWebAdapterError extends Error {
  readonly status: number;
  readonly errorType: string;
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, options: ChatGptWebAdapterErrorOptions) {
    super(message);
    this.name = "ChatGptWebAdapterError";
    this.status = options.status;
    this.errorType = options.errorType;
    this.code = options.code;
    this.retryable = options.retryable;
  }
}

export function chatGptBrowserTabClosedError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "The ChatGPT browser tab was closed, so the Codex turn was cancelled.",
    {
      status: 499,
      errorType: "client_closed_request",
      code: "client_cancelled",
      retryable: false,
    }
  );
}

export function chatGptStoppedThinkingError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "ChatGPT remained in 'Stopped thinking' for 5 seconds, so the Codex turn was cancelled.",
    {
      status: 499,
      errorType: "client_closed_request",
      code: "client_cancelled",
      retryable: false,
    }
  );
}

export function chatGptRetainedConversationUnavailableError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError("The retained ChatGPT conversation is no longer available.", {
    status: 409,
    errorType: "invalid_request_error",
    code: "compaction_source_unavailable",
    retryable: false,
  });
}
