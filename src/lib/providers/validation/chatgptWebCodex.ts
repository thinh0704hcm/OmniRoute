import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chatGptWebCodexRuntimeHeaded } from "@/shared/constants/chatgptWebCodex";

import { CHATGPT_WEB_CODEX_CONNECTOR_NAME } from "@/shared/constants/chatgptWebCodex";
import { resolvePlaywrightProxy } from "@omniroute/open-sse/services/browserPool.ts";
import { inspectBrowserLoginCapabilities } from "@omniroute/open-sse/vendor/codex-chatgpt-web/browser-login.ts";
import { decodeChatGptWebCodexSecrets } from "@omniroute/open-sse/executors/chatgpt-web-codex/credentials.ts";
import {
  connectionRuntimePaths,
  ensureConnectionStorageState,
  ensureConnectionStorageStateFromCredential,
} from "@omniroute/open-sse/executors/chatgpt-web-codex/storageState.ts";
import {
  CHATGPT_BROWSER_LAUNCH_STATUS,
  ChatGptBrowserLaunchError,
  ChatGptWebAdapterError,
} from "@omniroute/open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/adapter-error.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

// detectChromeExecutable (executors/chatgpt-web-codex.ts) is imported
// dynamically below, not statically here: this module is re-exported through
// the shared `@/lib/providers/validation` barrel that every provider
// validator's callers pull in, and executors/chatgpt-web-codex.ts's own
// import chain (its vendor browser adapter -> token-estimate.ts -> tiktoken's
// WASM tokenizer) fails to bundle under Turbopack dev mode even with
// `tiktoken` server-externalized -- turning validation of an unrelated
// provider into a route-wide crash for anyone who merely imports the barrel.
// A static import here evaluates that whole chain unconditionally.

export async function validateChatGptWebCodexProvider({
  apiKey,
  providerSpecificData = {},
  allowLocalSpawn = true,
  credentials,
}: {
  apiKey?: string;
  providerSpecificData?: Record<string, unknown>;
  credentials?: { connectionId?: string };
  /**
   * Whether this caller may make the host launch a browser. Remote-reachable routes pass
   * `false` for non-loopback callers (Hard Rules #15/#17); internal callers keep the default.
   */
  allowLocalSpawn?: boolean;
}) {
  try {
    const secrets = decodeChatGptWebCodexSecrets(String(apiKey || ""));
    if (!secrets.cookie && !secrets.storageState) {
      return {
        valid: false,
        error:
          "A fresh ChatGPT cookie or a saved browser state is required for browser validation.",
      };
    }
    const cdpEndpoint = process.env.CHATGPT_WEB_CODEX_CDP_URL?.trim();
    // Attaching to an operator-configured CDP endpoint starts nothing on this host; launching
    // a local browser does, so a remote caller never gets that far.
    if (!allowLocalSpawn && !cdpEndpoint) {
      return {
        valid: false,
        error:
          "ChatGPT Web (Codex) browser verification needs a request from this machine. Validate the connection locally, or configure CHATGPT_WEB_CODEX_CDP_URL.",
      };
    }
    const { detectChromeExecutable } =
      await import("@omniroute/open-sse/executors/chatgpt-web-codex.ts");
    const chromeExecutablePath = detectChromeExecutable(
      typeof providerSpecificData.chromeExecutablePath === "string"
        ? providerSpecificData.chromeExecutablePath
        : undefined
    );
    const validationId = `validation-${randomBytes(12).toString("hex")}`;
    const paths = connectionRuntimePaths(validationId);
    const retainValidation = !credentials?.connectionId;
    if (secrets.cookie) ensureConnectionStorageState(validationId, secrets.cookie);
    else ensureConnectionStorageStateFromCredential(validationId, secrets);
    let capabilities;
    try {
      const proxy = await resolvePlaywrightProxy("chatgpt-web-codex");
      capabilities = await inspectBrowserLoginCapabilities({
        appName: CHATGPT_WEB_CODEX_CONNECTOR_NAME,
        regularChat: true,
        ...(chromeExecutablePath ? { chromeExecutablePath } : {}),
        ...(cdpEndpoint ? { cdpEndpoint } : {}),
        storageStatePath: paths.storageStatePath,
        headed: chatGptWebCodexRuntimeHeaded(),
        proAvailable: false,
        autoApproveToolCalls: false,
        ...(proxy ? { proxy } : {}),
      });
    } catch (error) {
      rmSync(paths.root, { recursive: true, force: true });
      throw error;
    }
    if (!retainValidation) rmSync(paths.root, { recursive: true, force: true });
    return {
      valid: true,
      error: null,
      method: "headless-browser",
      capabilities: {
        browser: "ready",
        storageState: "verified",
        login: "authenticated",
        chatComposer: "ready",
        solAvailable: capabilities.solAvailable,
        proAvailable: capabilities.proAvailable,
      },
      providerSpecificData: {
        solAvailable: capabilities.solAvailable,
        proAvailable: capabilities.proAvailable,
        browserVerified: true,
        codexWebModels: capabilities.codexWebModels,
        ...(chromeExecutablePath ? { chromeExecutablePath } : {}),
        ...(retainValidation ? { validationId } : {}),
      },
    };
  } catch (error) {
    return {
      valid: false,
      error: sanitizeErrorMessage(error instanceof Error ? error.message : error),
      ...(error instanceof ChatGptWebAdapterError ? { statusCode: error.status } : {}),
      ...(error instanceof ChatGptBrowserLaunchError
        ? { statusCode: CHATGPT_BROWSER_LAUNCH_STATUS }
        : {}),
    };
  }
}
