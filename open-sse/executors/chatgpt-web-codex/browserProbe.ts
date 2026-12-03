import type { Page } from "playwright-core";
import { chatGptWebCodexRuntimeHeaded } from "@/shared/constants/chatgptWebCodex";
import { resolvePlaywrightProxy } from "../../services/browserPool.ts";
import { withWebAccountPage } from "../../utils/webAccountLogin.ts";
import {
  isLegacySessWebAccountCredential,
  isWebAccountCredential,
  WEB_ACCOUNT_MIGRATION_MESSAGE,
} from "../../utils/webAccountCredentials.ts";
import { withStoredChatGptBrowserPage } from "../../vendor/codex-chatgpt-web/browser-login.ts";
import { detectChromeExecutable } from "../chatgpt-web-codex.ts";
import { decodeChatGptWebCodexSecrets } from "./credentials.ts";
import { ensureConnectionStorageStateFromCredential } from "./storageState.ts";

export type ChatGptWebProbeConnection = {
  id?: unknown;
  apiKey?: unknown;
  providerSpecificData?: unknown;
};

export async function probeChatGptWebCodexBrowser<T>(
  connection: ChatGptWebProbeConnection,
  read: (page: Page) => Promise<T>
): Promise<T> {
  const data = connection.providerSpecificData as Record<string, unknown> | null | undefined;
  const connectionId = typeof connection.id === "string" ? connection.id.trim() : "";
  const credential =
    typeof connection.apiKey === "string" && connection.apiKey.trim()
      ? connection.apiKey.trim()
      : typeof data?.cookie === "string"
        ? data.cookie.trim()
        : "";
  if (!connectionId || !credential) {
    throw new Error("ChatGPT Web (Codex) connection credentials are missing");
  }
  if (isLegacySessWebAccountCredential("chatgpt-web-codex", credential)) {
    throw new Error(WEB_ACCOUNT_MIGRATION_MESSAGE);
  }

  const chromeExecutablePath = detectChromeExecutable(
    typeof data?.chromeExecutablePath === "string" ? data.chromeExecutablePath : undefined
  );
  const proxy = await resolvePlaywrightProxy("chatgpt-web-codex");
  if (isWebAccountCredential(credential)) {
    return withWebAccountPage(
      "chatgpt-web-codex",
      connectionId,
      credential,
      {
        chromeExecutablePath,
        ...(proxy ? { proxy } : {}),
      },
      read
    );
  }

  const state = ensureConnectionStorageStateFromCredential(
    connectionId,
    decodeChatGptWebCodexSecrets(credential)
  );
  const cdpEndpoint =
    typeof data?.browserCdpEndpoint === "string" && data.browserCdpEndpoint.trim()
      ? data.browserCdpEndpoint.trim()
      : process.env.CHATGPT_WEB_CODEX_CDP_URL?.trim();
  return withStoredChatGptBrowserPage(
    {
      chromeExecutablePath,
      cdpEndpoint,
      headed: chatGptWebCodexRuntimeHeaded(),
      ...(proxy ? { proxy } : {}),
    },
    state,
    read
  );
}
