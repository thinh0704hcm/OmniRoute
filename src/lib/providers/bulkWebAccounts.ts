import { NextResponse } from "next/server";
import {
  classifyWebAccountCredential,
  decodeWebAccountCredentials,
  type WebAccountProvider,
} from "@omniroute/open-sse/utils/webAccountCredentials.ts";
import { runWithProxyContextOrDirect } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { getAuditRequestContext, logAuditEvent } from "@/lib/compliance/index";
import { resolveProxyForProvider } from "@/lib/db/proxies";
import { getProxyForLevel } from "@/lib/db/settings";
import { createProviderConnection, getProviderConnections } from "@/models";
import { getRequestPeerLocality } from "@/shared/utils/apiAuth";
import { resolveBulkNameCollisions } from "@/shared/utils/bulkApiKeyParser";
import { validateProviderApiKey } from "./validation";
import { getWebAccountOperatorAction } from "./webAccountOperatorAction";

type WebAccountBulkOptions = {
  provider: WebAccountProvider;
  entries: { name: string; apiKey: string }[];
  priority?: number;
  globalPriority?: number | null;
  via: "bulk" | "bulk_web_session";
};

type WebAccountProbe = {
  valid: boolean;
  error?: string | null;
  statusCode?: number | null;
  webLoginError?: boolean;
  providerSpecificData?: Record<string, unknown>;
};

const verification = globalThis as typeof globalThis & { omniBulkWebAccountInFlight?: boolean };
const safeCookieErrors = new Set([
  "ChatGPT is signed out; paste a fresh cookie or use account sign-in",
  "ChatGPT requires a browser security check. No sign-in was attempted.",
  "ChatGPT could not open the sidebar menu for Codex mode.",
  "ChatGPT did not expose the sidebar menu for Codex mode.",
]);

function failedEntry(message: string, stop = false) {
  return NextResponse.json({
    success: 0,
    failed: 1,
    total: 1,
    created: [],
    errors: [{ index: 0, message, stop }],
  });
}

export async function createBulkWebAccount(
  request: Request,
  { provider, entries, priority, globalPriority, via }: WebAccountBulkOptions
) {
  if (entries.length !== 1) {
    return NextResponse.json(
      { error: "Submit one web account at a time.", stop: true },
      { status: 400 }
    );
  }
  const entry = entries[0];
  const name = entry.name.trim();
  if (
    !name ||
    /[^\s@]+@[^\s@]+\.[^\s@]+|[|\r\n{}]|^login:/i.test(name) ||
    name === entry.apiKey.trim()
  ) {
    return failedEntry("Enter a display name that does not contain account credentials.");
  }

  let credential: ReturnType<typeof classifyWebAccountCredential>;
  try {
    credential = classifyWebAccountCredential(provider, entry.apiKey);
    if (credential.kind === "login") {
      const { password, totpSeed } = decodeWebAccountCredentials(credential.value);
      if (name === password || name === totpSeed) {
        return failedEntry("Enter a display name that does not contain account credentials.");
      }
    } else if (name === credential.value) {
      return failedEntry("Enter a display name that does not contain account credentials.");
    }
  } catch {
    return failedEntry("Enter a valid account sign-in or session credential.");
  }

  if (verification.omniBulkWebAccountInFlight) {
    return failedEntry("Another web account verification is already in progress.", true);
  }
  verification.omniBulkWebAccountInFlight = true;
  try {
    const allowLocalSpawn = getRequestPeerLocality(request) !== "remote";
    const webLogin =
      credential.kind === "login" ? await getWebAccountOperatorAction(request) : undefined;
    if (credential.kind === "login" && !allowLocalSpawn) {
      return failedEntry("Verify browser account sign-in from the OmniRoute host.", true);
    }
    if (credential.kind === "login" && !webLogin) {
      return failedEntry("Start account sign-in from the authenticated dashboard.", true);
    }

    const proxy =
      (await resolveProxyForProvider(provider)) ||
      (await getProxyForLevel("provider", provider)) ||
      (await getProxyForLevel("global")) ||
      null;
    const probe: WebAccountProbe = await runWithProxyContextOrDirect(proxy, () =>
      validateProviderApiKey({
        provider,
        apiKey: credential.value,
        allowLocalSpawn,
        webLogin,
      })
    );
    if (!probe.valid) {
      if (probe.statusCode === 429) {
        return failedEntry("The provider rate-limited verification. Try again later.", true);
      }
      const safeError =
        credential.kind === "login"
          ? probe.webLoginError
          : provider === "chatgpt-web-codex" && safeCookieErrors.has(probe.error ?? "");
      return failedEntry(
        (safeError && probe.error) || "The provider could not verify this credential.",
        true
      );
    }
    request.signal.throwIfAborted();

    const { validationId, ...capabilities } = probe.providerSpecificData || {};
    let apiKey = credential.value;
    if (provider === "chatgpt-web-codex" && credential.kind === "cookie") {
      const { finalizeValidatedChatGptWebCodexSecrets } =
        await import("@omniroute/open-sse/services/chatgptWebCodexAdmin.ts");
      apiKey = finalizeValidatedChatGptWebCodexSecrets(
        apiKey,
        typeof validationId === "string" ? validationId : ""
      ).encodedCredential;
    }

    const existing = await getProviderConnections({ provider, authType: "apikey" });
    const [{ name: availableName }] = resolveBulkNameCollisions(
      [{ name }],
      existing.map((connection) => String(connection.name ?? ""))
    );
    request.signal.throwIfAborted();
    const { id } = await createProviderConnection({
      provider,
      authType: "apikey",
      name: availableName,
      apiKey,
      priority: priority || 1,
      globalPriority: globalPriority || null,
      providerSpecificData: capabilities,
      isActive: true,
      testStatus: "active",
    });
    const { ipAddress, requestId } = getAuditRequestContext(request);
    logAuditEvent({
      action: "provider.credentials.created",
      actor: "admin",
      target: `${provider}:${id}`,
      resourceType: "provider_credentials",
      status: "success",
      ipAddress: ipAddress || undefined,
      requestId,
      metadata: { provider, via },
    });
    return NextResponse.json({ success: 1, failed: 0, total: 1, created: [{ id }], errors: [] });
  } catch {
    return failedEntry("The web account could not be verified or saved.", true);
  } finally {
    verification.omniBulkWebAccountInFlight = false;
  }
}
