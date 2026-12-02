import { existsSync } from "node:fs";

import {
  browserLoginStateExists,
  storedBrowserLoginCapabilities,
} from "../../vendor/codex-chatgpt-web/browser-login.ts";
import { isWebAccountCredential } from "../../utils/webAccountCredentials.ts";
import { loadPatchright } from "../../utils/optionalPatchright.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { detectChromeExecutable } from "../chatgpt-web-codex.ts";
import { decodeChatGptWebCodexSecrets } from "./credentials.ts";
import { getChatGptWebCodexRuntimeCounts } from "./runtime.ts";
import {
  connectionRuntimePaths,
  ensureConnectionStorageStateFromCredential,
} from "./storageState.ts";
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function getChatGptWebCodexDoctorStatus(connection: {
  id?: unknown;
  apiKey?: unknown;
  providerSpecificData?: unknown;
  lastError?: unknown;
}) {
  const connectionId = typeof connection.id === "string" ? connection.id : "";
  const data = record(connection.providerSpecificData);
  const paths = connectionRuntimePaths(connectionId);
  const accountLogin = isWebAccountCredential(connection.apiKey);
  const cdpConfigured = !accountLogin && Boolean(process.env.CHATGPT_WEB_CODEX_CDP_URL?.trim());
  const chrome = detectChromeExecutable(
    typeof data.chromeExecutablePath === "string" ? data.chromeExecutablePath : undefined
  );
  const bundledChromium =
    !chrome && !cdpConfigured
      ? await loadPatchright().then(
          ({ chromium }) => existsSync(chromium.executablePath()),
          () => false
        )
      : false;
  let storageState = false;
  let login = false;
  let solAvailable = data.solAvailable !== false;
  let proAvailable = data.proAvailable === true;
  let credential = false;
  try {
    if (accountLogin) {
      credential = true;
      login = data.browserVerified === true;
    } else {
      const secrets = decodeChatGptWebCodexSecrets(String(connection.apiKey || ""));
      credential = Boolean(secrets.storageState);
      if (credential) ensureConnectionStorageStateFromCredential(connectionId, secrets);
      storageState = existsSync(paths.storageStatePath);
      login = browserLoginStateExists({ storageStatePath: paths.storageStatePath });
      if (login) {
        const stored = storedBrowserLoginCapabilities({ storageStatePath: paths.storageStatePath });
        solAvailable = stored.solAvailable ?? solAvailable;
        proAvailable = stored.proAvailable ?? proAvailable;
      }
    }
  } catch {
    credential = false;
  }

  const runtime = getChatGptWebCodexRuntimeCounts();
  return {
    browser: {
      ready: Boolean(chrome || bundledChromium || cdpConfigured),
      mode: accountLogin
        ? "account-login"
        : cdpConfigured
          ? "internal-cdp"
          : chrome || bundledChromium
            ? "local-chromium"
            : "unavailable",
    },
    storageState: { ready: storageState && credential },
    login: { ready: login },
    chatComposer: { ready: login },
    tools: { mode: "text", execution: "client" },
    runtime,
    solAvailable,
    proAvailable,
    recovery: {
      interactiveLoginRequired: storageState && !login,
    },
    lastError:
      typeof connection.lastError === "string" && connection.lastError.trim()
        ? sanitizeErrorMessage(connection.lastError)
        : null,
  };
}
