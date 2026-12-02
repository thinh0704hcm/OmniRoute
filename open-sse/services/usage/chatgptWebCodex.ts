import {
  probeChatGptWebCodexBrowser,
  type ChatGptWebProbeConnection,
} from "../../executors/chatgpt-web-codex/browserProbe.ts";
import { sanitizeErrorMessage } from "../../utils/errorSanitization.ts";
import { readChatGptWebUsage } from "../../vendor/codex-chatgpt-web/web-usage.ts";
import { throttleQuotaFetch } from "../quotaFetchThrottle.ts";

export async function getChatGptWebCodexUsage(connection: ChatGptWebProbeConnection) {
  try {
    await throttleQuotaFetch();
    const usage = await probeChatGptWebCodexBrowser(connection, readChatGptWebUsage);
    if (!Object.keys(usage.quotas).length) {
      return { ...usage, message: "The ChatGPT Usage overview did not report any plan limits." };
    }
    return usage;
  } catch (error) {
    return {
      message: `Could not read ChatGPT Web usage: ${sanitizeErrorMessage(error instanceof Error ? error.message : error)}`,
    };
  }
}
