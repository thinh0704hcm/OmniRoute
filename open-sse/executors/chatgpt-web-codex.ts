import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContextOptions } from "playwright-core";

import {
  CHATGPT_WEB_CODEX_CONNECTOR_NAME,
  chatGptWebCodexRuntimeHeaded,
} from "@/shared/constants/chatgptWebCodex";

import { resolvePlaywrightProxy } from "../services/browserPool.ts";
import { isVerifiedNativeCodexRequest } from "../config/codexIdentity.ts";
import { FORMATS } from "../translator/formats.ts";
import {
  buildErrorBody,
  errorResponse as canonicalErrorResponse,
  sanitizeErrorMessage,
} from "../utils/error.ts";
import {
  isLegacySessWebAccountCredential,
  isWebAccountCredential,
  WEB_ACCOUNT_MIGRATION_MESSAGE,
} from "../utils/webAccountCredentials.ts";
import {
  assertWebAccountPageSignedIn,
  borrowWebAccount,
  WebAccountLoginError,
  type WebAccountSession,
} from "../utils/webAccountLogin.ts";
import { drainAwareFailureStatus, isInstanceDraining } from "../utils/drainStatus.ts";
import { webConversationCaller } from "../utils/webConversationHeads.ts";
import { parseWebQuotaRetryDelayMs } from "../utils/webQuotaNotice.ts";
import {
  CHATGPT_BROWSER_LAUNCH_FAILED,
  CHATGPT_BROWSER_LAUNCH_STATUS,
  ChatGptBrowserLaunchError,
  ChatGptWebAdapterError,
} from "../vendor/codex-chatgpt-web/adapters/chatgpt-web/adapter-error.ts";
import { readChatGptCodexPicker } from "../vendor/codex-chatgpt-web/codex-picker.ts";
import { CHATGPT_TEMPORARY_CHAT_URL } from "../vendor/codex-chatgpt-web/chatgpt-session.ts";
import {
  chatGptWebTraceId,
  createChatGptWebAdapter,
} from "../vendor/codex-chatgpt-web/adapters/chatgpt-web/index.ts";
import { ChatGptBrowserWorker } from "../vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";
import {
  storedBrowserLoginCapabilities,
  inspectBrowserLoginCapabilities,
} from "../vendor/codex-chatgpt-web/browser-login.ts";
import { extractChatGptTurnIdentity } from "../vendor/codex-chatgpt-web/adapters/chatgpt-web/environment.ts";
import { bridgeToResponsesSSE, buildResponseJSON } from "../vendor/codex-chatgpt-web/bridge.ts";
import { AsyncEventQueue } from "../vendor/codex-chatgpt-web/event-queue.ts";
import { parseRequest } from "../vendor/codex-chatgpt-web/responses/parser.ts";
import {
  expandPreviousResponseInput,
  rememberResponseState,
} from "../vendor/codex-chatgpt-web/responses/state.ts";
import type {
  AdapterEvent,
  CodexParsedRequest,
  CodexProviderConfig,
} from "../vendor/codex-chatgpt-web/types.ts";
import { BaseExecutor, type ExecuteInput, type ExecutorExecuteResult } from "./base.ts";
import {
  IncompatibleChatGptWebCodexEffortError,
  reasoningEffortOf,
  readCodexWebModelCatalog,
  resolveCodexWebPickerRoute,
  resolveCodexWebPickerRouteWithRefresh,
  validateCodexWebPickerEffort,
} from "./chatgpt-web-codex/models.ts";
import {
  connectionRuntimePaths,
  ensureConnectionStorageStateFromCredential,
  readConnectionStorageState,
} from "./chatgpt-web-codex/storageState.ts";
import {
  decodeChatGptWebCodexSecrets,
  encodeChatGptWebCodexSecrets,
} from "./chatgpt-web-codex/credentials.ts";
import { trackChatGptWebCodexRuntime } from "./chatgpt-web-codex/runtime.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };
const SSE_HEADERS = {
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "Content-Type": "text/event-stream; charset=utf-8",
};

function errorResponse(status: number, message: unknown, code = "chatgpt_web_codex_error") {
  return new Response(
    JSON.stringify(
      buildErrorBody(status, sanitizeErrorMessage(message), undefined, {
        type:
          status === 429
            ? "rate_limit_error"
            : status >= 500
              ? "provider_error"
              : "invalid_request_error",
        code,
      })
    ),
    { status, headers: JSON_HEADERS }
  );
}

export function chatGptWebCodexQuotaResponse(message: string): Response {
  const response = errorResponse(429, message, "rate_limit_exceeded");
  const retryAfterMs = parseWebQuotaRetryDelayMs(message);
  if (retryAfterMs) response.headers.set("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
  return response;
}

function wrapped(response: Response, body: unknown): ExecutorExecuteResult {
  return {
    response,
    url: CHATGPT_TEMPORARY_CHAT_URL,
    headers: {},
    transformedBody: body,
    transport: "chatgpt-web-browser",
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nativeBody(body: unknown): Record<string, unknown> {
  const source = record(body);
  const copy = { ...source };
  delete copy._nativeCodexPassthrough;
  if (typeof copy.input === "string") {
    copy.input = [{ type: "message", role: "user", content: copy.input }];
  } else if (copy.input && typeof copy.input === "object" && !Array.isArray(copy.input)) {
    copy.input = [copy.input];
  }
  return copy;
}

function headersFromRecord(values?: Record<string, string> | null): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values ?? {})) headers.set(name, value);
  return headers;
}

function configuredString(data: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * The browser to launch. Only the operator chooses it: the server's own environment
 * (CHATGPT_WEB_CODEX_CHROME_PATH, CHROME_PATH) or the known install locations. `explicit`
 * comes from the connection's providerSpecificData — caller input on remote management
 * requests, stored and read again by health checks and inference — so it may only pick
 * one of those, never name another program on the host.
 */
export function detectChromeExecutable(explicit?: string): string | undefined {
  const operatorChoices = [
    process.env.CHATGPT_WEB_CODEX_CHROME_PATH,
    process.env.CHROME_PATH,
    "/usr/bin/patchright-chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    // Windows default install locations, the same set resolveChatGptWebChromeExecutable
    // (utils/chatgptWebExecutorAdapter.ts) accepts; without them Chrome was never found on
    // Windows and the connection could not be added (#18850).
    ...(process.env.PROGRAMFILES
      ? [join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")]
      : []),
    ...(process.env["PROGRAMFILES(X86)"]
      ? [join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe")]
      : []),
    ...(process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")]
      : []),
  ].filter((candidate): candidate is string => Boolean(candidate?.trim()));
  const preferred = explicit?.trim();
  const candidates =
    preferred && operatorChoices.includes(preferred)
      ? [preferred, ...operatorChoices]
      : operatorChoices;
  return candidates.find((candidate) => existsSync(candidate));
}

function responseStateNamespace(
  connectionId: string,
  parsed: CodexParsedRequest,
  headers?: Record<string, string> | null
): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.threadId || !identity.turnId) {
    throw new Error("Native Codex thread_id and turn_id are required");
  }
  return JSON.stringify([connectionId, webConversationCaller(headers), identity.threadId]);
}

function itemType(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const type = (value as Record<string, unknown>).type;
  return typeof type === "string" ? type : "";
}

function itemRole(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const role = (value as Record<string, unknown>).role;
  return typeof role === "string" ? role : "";
}

export function inputHasSelfContainedCodexContinuation(body: Record<string, unknown>): boolean {
  const input = Array.isArray(body.input) ? body.input : [];
  let hasUser = false;
  let hasToolOutput = false;
  for (const item of input) {
    if (itemRole(item) === "user" || itemType(item) === "message") hasUser = true;
    if (itemType(item) === "function_call_output" || itemType(item) === "custom_tool_call_output") {
      hasToolOutput = true;
    }
  }
  return hasUser && hasToolOutput;
}

export function resolveChatGptWebCodexPreviousResponse(
  body: Record<string, unknown>,
  namespace: string
): { body: Record<string, unknown>; ok: boolean } {
  if (typeof body.previous_response_id !== "string" || !body.previous_response_id.trim()) {
    return { body, ok: true };
  }
  const expanded = expandPreviousResponseInput(body, namespace);
  if (expanded !== body) return { body: record(expanded), ok: true };
  if (!inputHasSelfContainedCodexContinuation(body)) return { body, ok: false };
  const next = { ...body };
  delete next.previous_response_id;
  return { body: next, ok: true };
}

function accountingReasoningFor(
  effort: string | undefined,
  solAvailable: boolean,
  proAvailable: boolean
): string {
  if (!solAvailable) return effort === "medium" ? "medium" : "low";
  if (proAvailable) return effort ?? "high";
  if (effort === "low" || effort === "medium") return effort;
  return "high";
}

function buildProviderConfig(
  input: ExecuteInput,
  parsed: CodexParsedRequest,
  route: ReturnType<typeof resolveCodexWebPickerRoute>,
  storageStatePath: string | undefined,
  connectionId: string,
  authenticatedBrowser?: WebAccountSession,
  proxy?: BrowserContextOptions["proxy"]
): CodexProviderConfig {
  const data = record(input.credentials.providerSpecificData);
  const paths = connectionRuntimePaths(connectionId);
  const cdpEndpoint =
    configuredString(data, "browserCdpEndpoint") ?? process.env.CHATGPT_WEB_CODEX_CDP_URL;
  const chromeExecutablePath = detectChromeExecutable(
    configuredString(data, "chromeExecutablePath")
  );

  const proAvailable = data.proAvailable === true;
  const solAvailable = data.solAvailable === true || !route.modelId.endsWith("-luna");
  const accountingModel = solAvailable ? "gpt-5.6-sol" : "gpt-5.6-luna";
  parsed.modelId = accountingModel;
  parsed.options.reasoning = accountingReasoningFor(route.effort, solAvailable, proAvailable);

  return {
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    defaultModel: accountingModel,
    models: [accountingModel],
    chatgptWeb: {
      appName: CHATGPT_WEB_CODEX_CONNECTOR_NAME,
      ...(storageStatePath ? { storageStatePath } : {}),
      ...(authenticatedBrowser ? { authenticatedBrowser } : {}),
      ...(chromeExecutablePath ? { chromeExecutablePath } : {}),
      ...(cdpEndpoint && !authenticatedBrowser ? { cdpEndpoint } : {}),
      brokerSocketPath: paths.brokerSocketPath,
      threadEnvironmentStatePath: paths.threadEnvironmentStatePath,
      lunaCheckpointStatePath: paths.lunaCheckpointStatePath,
      headed: chatGptWebCodexRuntimeHeaded(),
      localToolsEnabled: false,
      ...(proxy ? { proxy } : {}),
      textTools: true,
      conversationScope: JSON.stringify([paths.root, route.modelId, route.effort]),
      codexPickerSelection: { modelId: route.modelId, effort: route.effort },
      solAvailable,
      proAvailable,
      autoApproveToolCalls: false,
    },
  };
}

function toolMaps(parsed: CodexParsedRequest) {
  const namespace = new Map<string, { namespace: string; name: string }>();
  const freeform = new Set<string>();
  const toolSearch = new Set<string>();
  for (const tool of parsed.context.tools ?? []) {
    const wireName = tool.namespace ? `${tool.namespace}__${tool.name}` : tool.name;
    if (tool.namespace) namespace.set(wireName, { namespace: tool.namespace, name: tool.name });
    if (tool.freeform) freeform.add(wireName);
    if (tool.toolSearch) toolSearch.add(wireName);
  }
  return { namespace, freeform, toolSearch };
}

export class ChatGptWebCodexExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt-web-codex", {
      id: "chatgpt-web-codex",
      baseUrl: "https://chatgpt.com",
      format: FORMATS.OPENAI_RESPONSES,
    });
  }

  override async execute(input: ExecuteInput): Promise<ExecutorExecuteResult> {
    let login: Awaited<ReturnType<typeof borrowWebAccount>> | undefined;
    try {
      const body = record(input.body);
      if (
        input.clientResponseFormat !== FORMATS.OPENAI_RESPONSES ||
        body._nativeCodexPassthrough !== true
      ) {
        return wrapped(
          errorResponse(
            400,
            "ChatGPT Web (Codex) supports only native /v1/responses requests",
            "unsupported_endpoint"
          ),
          input.body
        );
      }
      if (!isVerifiedNativeCodexRequest(body, input.clientHeaders)) {
        return wrapped(
          errorResponse(
            400,
            "ChatGPT Web (Codex) requires a verified Codex client request with thread_id and turn_id",
            "unverified_codex_client"
          ),
          input.body
        );
      }

      const connectionId = input.credentials.connectionId?.trim();
      const apiKey = input.credentials.apiKey?.trim();
      const importedCookie = input.credentials.providerSpecificData?.cookie;
      const encodedCredentials =
        apiKey || (typeof importedCookie === "string" ? importedCookie.trim() : "");
      if (!connectionId || !encodedCredentials) {
        return wrapped(
          errorResponse(401, "ChatGPT Web (Codex) connection credentials are missing"),
          input.body
        );
      }
      if (isLegacySessWebAccountCredential(this.provider, encodedCredentials)) {
        return wrapped(
          errorResponse(401, WEB_ACCOUNT_MIGRATION_MESSAGE, "web_account_migration_required"),
          input.body
        );
      }
      const useAccountLogin = isWebAccountCredential(encodedCredentials);
      const secrets = useAccountLogin ? {} : decodeChatGptWebCodexSecrets(encodedCredentials);

      const initialBody = nativeBody(input.body);
      const requestedEffort = reasoningEffortOf(initialBody);
      validateCodexWebPickerEffort(input.model, requestedEffort);
      const initialParsed = parseRequest(initialBody);
      const namespace = responseStateNamespace(connectionId, initialParsed, input.clientHeaders);
      const resolvedPrevious = resolveChatGptWebCodexPreviousResponse(initialBody, namespace);
      if (!resolvedPrevious.ok) {
        return wrapped(
          errorResponse(
            409,
            "previous_response_id does not belong to this verified Codex thread",
            "invalid_previous_response_binding"
          ),
          initialBody
        );
      }
      const expandedBody = resolvedPrevious.body;
      const parsed = parseRequest(expandedBody);

      const providerData = { ...record(input.credentials.providerSpecificData) };
      const chromeExecutablePath = detectChromeExecutable(
        configuredString(providerData, "chromeExecutablePath")
      );
      const proxy = await resolvePlaywrightProxy("chatgpt-web-codex");
      const loginOptions = {
        chromeExecutablePath,
        ...(proxy ? { proxy } : {}),
      };
      let catalog = readCodexWebModelCatalog(providerData.codexWebModels);
      let inspectedPicker = false;
      const rememberCatalog = async (models: typeof catalog) => {
        providerData.codexWebModels = models;
        providerData.solAvailable = models.some(({ id }) => id.endsWith("-sol"));
        providerData.proAvailable = models.some(({ efforts }) => efforts.includes("max"));
        providerData.browserVerified = true;
        await input.onCredentialsRefreshed?.({ providerSpecificData: providerData });
        return models;
      };
      let refreshCatalog: () => Promise<typeof catalog>;
      let storageStatePath: string | undefined;
      if (useAccountLogin) {
        login = await borrowWebAccount(
          "chatgpt-web-codex",
          connectionId,
          encodedCredentials,
          loginOptions
        );
        const borrowed = login;
        refreshCatalog = async () => {
          const page = await borrowed.context.newPage();
          try {
            await page.goto("https://chatgpt.com/", {
              waitUntil: "domcontentloaded",
              timeout: 25_000,
            });
            await assertWebAccountPageSignedIn(page, "chatgpt-web-codex");
            return rememberCatalog(await readChatGptCodexPicker(page));
          } finally {
            await page.close().catch(() => {});
          }
        };
      } else {
        const storedStatePath = ensureConnectionStorageStateFromCredential(connectionId, secrets);
        storageStatePath = storedStatePath;
        const cdpEndpoint =
          configuredString(providerData, "browserCdpEndpoint") ??
          process.env.CHATGPT_WEB_CODEX_CDP_URL;
        const runtimePaths = connectionRuntimePaths(connectionId);
        const loginConfig = {
          regularChat: true,
          appName:
            configuredString(providerData, "connectorName", "appName") ??
            CHATGPT_WEB_CODEX_CONNECTOR_NAME,
          ...(chromeExecutablePath ? { chromeExecutablePath } : {}),
          ...(cdpEndpoint ? { cdpEndpoint } : {}),
          storageStatePath: storedStatePath,
          brokerSocketPath: runtimePaths.brokerSocketPath,
          headed: chatGptWebCodexRuntimeHeaded(),
          proAvailable: providerData.proAvailable === true,
          autoApproveToolCalls: false,
          ...(proxy ? { proxy } : {}),
        };
        const stored = storedBrowserLoginCapabilities(loginConfig);
        refreshCatalog = async () => {
          const capabilities = await inspectBrowserLoginCapabilities(loginConfig);
          return rememberCatalog(readCodexWebModelCatalog(capabilities.codexWebModels));
        };
        if (!catalog.length || stored.solAvailable === undefined) {
          const storedCatalog = readCodexWebModelCatalog(stored.codexWebModels);
          if (storedCatalog.length) {
            catalog = await rememberCatalog(storedCatalog);
          } else {
            catalog = await refreshCatalog();
            inspectedPicker = true;
          }
        }
      }
      const route = inspectedPicker
        ? resolveCodexWebPickerRoute(input.model, requestedEffort, catalog)
        : await resolveCodexWebPickerRouteWithRefresh(
            input.model,
            requestedEffort,
            catalog,
            refreshCatalog
          );
      const maps = toolMaps(parsed);
      const events = new AsyncEventQueue<AdapterEvent>();
      const incoming = {
        headers: headersFromRecord(input.clientHeaders),
        abortSignal: input.signal ?? undefined,
      };
      let traceId: string;
      const makeAdapter = () => {
        const provider = buildProviderConfig(
          {
            ...input,
            credentials: { ...input.credentials, providerSpecificData: providerData },
          },
          parsed,
          route,
          storageStatePath,
          connectionId,
          login,
          proxy
        );
        const worker = ChatGptBrowserWorker.forProvider(provider);
        trackChatGptWebCodexRuntime(
          worker,
          connectionRuntimePaths(connectionId).brokerSocketPath,
          login?.browser
        );
        traceId = chatGptWebTraceId(provider, parsed, incoming.headers);
        return createChatGptWebAdapter(provider);
      };
      const adapter = makeAdapter();
      const warnTurnFailure = (event: Extract<AdapterEvent, { type: "error" }>) => {
        if (event.status === 499 || input.signal?.aborted) return;
        const message = sanitizeErrorMessage(event.message);
        const detail = JSON.stringify({
          traceId,
          model: route.id,
          correlationId: input.correlationId ?? undefined,
          code: event.code,
          status: event.status,
          message,
        });
        if (input.log?.warn) input.log.warn("CHATGPT_WEB_CODEX", detail);
        else console.warn("[CHATGPT_WEB_CODEX]", detail);
      };
      let emittedOutput = false;
      const emit = (event: AdapterEvent) => {
        if (event.type !== "heartbeat") emittedOutput = true;
        if (event.type === "error") warnTurnFailure(event);
        events.push(event);
      };
      const run = async () => {
        try {
          try {
            await adapter.runTurn(parsed, incoming, emit);
          } catch (error) {
            // The adapter preserves this error type only before activating Send.
            if (
              !login ||
              !(error instanceof WebAccountLoginError) ||
              emittedOutput ||
              input.signal?.aborted
            )
              throw error;
            login.invalidate();
            await login.release();
            login = undefined;
            login = await borrowWebAccount(
              "chatgpt-web-codex",
              connectionId,
              encodedCredentials,
              loginOptions
            );
            input.signal?.throwIfAborted();
            await makeAdapter().runTurn(parsed, incoming, emit);
          }
        } catch (error) {
          const message = sanitizeErrorMessage(error instanceof Error ? error.message : error);
          const adapterError = error instanceof ChatGptWebAdapterError ? error : undefined;
          const launchError = error instanceof ChatGptBrowserLaunchError ? error : undefined;
          const loginFailed = error instanceof WebAccountLoginError;
          if (loginFailed) login?.invalidate();
          const status = drainAwareFailureStatus(
            launchError
              ? CHATGPT_BROWSER_LAUNCH_STATUS
              : loginFailed
                ? 401
                : (adapterError?.status ?? 502)
          );
          emit({
            type: "error",
            message,
            status,
            errorType:
              status === 499
                ? "client_disconnected"
                : loginFailed
                  ? "authentication_error"
                  : (adapterError?.errorType ?? "provider_error"),
            code:
              status === 499
                ? "client_disconnected"
                : launchError
                  ? CHATGPT_BROWSER_LAUNCH_FAILED
                  : loginFailed
                    ? error.code
                    : (adapterError?.code ?? "chatgpt_web_codex_turn_failed"),
            ...(status !== 499 && launchError ? { browserLaunchError: launchError } : {}),
          });
        } finally {
          try {
            if (storageStatePath) {
              const storageState = readConnectionStorageState(storageStatePath);
              const refreshed = encodeChatGptWebCodexSecrets({
                storageState,
                runtimeKey: secrets.runtimeKey,
              });
              // Keep imported cookie rows editable via their original credential field.
              await input.onCredentialsRefreshed?.(
                apiKey
                  ? { apiKey: refreshed }
                  : { providerSpecificData: { ...providerData, cookie: refreshed } }
              );
            }
          } catch (refreshError) {
            input.log?.warn?.(
              "CHATGPT_WEB_CODEX",
              sanitizeErrorMessage(
                refreshError instanceof Error ? refreshError.message : refreshError
              )
            );
          } finally {
            await login?.release();
            events.close();
          }
        }
      };

      if (!input.stream) {
        const running = run();
        const collected = await events.collect();
        await running;
        const drainFailure = collected.find(
          (event) => event.type === "error" && event.status === 499
        );
        if (drainFailure?.type === "error") {
          // Our own shutdown stopped the ChatGPT Web runtime under a request that
          // was still in flight, so the turn was never really served. Answer 499
          // (client_disconnected) with the canonical body of the repo's
          // errorResponse helper, so the runtime does not read our own teardown as
          // provider ill health. gracefulShutdown.cleanup() stops this runtime via
          // stopChatGptWebCodexRuntime(); see open-sse/utils/drainStatus.ts.
          return wrapped(canonicalErrorResponse(499, drainFailure.message), expandedBody);
        }
        const launchFailure = collected.find(
          (event) => event.type === "error" && event.browserLaunchError
        );
        if (launchFailure?.type === "error" && launchFailure.browserLaunchError) {
          return wrapped(
            errorResponse(
              CHATGPT_BROWSER_LAUNCH_STATUS,
              launchFailure.browserLaunchError.message,
              CHATGPT_BROWSER_LAUNCH_FAILED
            ),
            expandedBody
          );
        }
        const loginFailure = collected.find(
          (event) => event.type === "error" && event.code === "web_account_login_required"
        );
        if (loginFailure?.type === "error") {
          return wrapped(errorResponse(401, loginFailure.message, loginFailure.code), expandedBody);
        }
        const quotaFailure = collected.find(
          (event) => event.type === "error" && event.status === 429
        );
        if (quotaFailure?.type === "error") {
          return wrapped(chatGptWebCodexQuotaResponse(quotaFailure.message), expandedBody);
        }
        const clientFailure = collected.find(
          (event) => event.type === "error" && event.status === 400
        );
        if (clientFailure?.type === "error") {
          return wrapped(
            errorResponse(400, clientFailure.message, clientFailure.code),
            expandedBody
          );
        }
        const response = buildResponseJSON(collected, input.model, {
          hideThinkingSummary: parsed.options.hideThinkingSummary,
          toolNsMap: maps.namespace,
          freeformToolNames: maps.freeform,
          toolSearchToolNames: maps.toolSearch,
          compaction: parsed._compactionRequest,
        });
        rememberResponseState(expandedBody, response, { force: true, namespace });
        return wrapped(
          new Response(JSON.stringify(response), { status: 200, headers: JSON_HEADERS }),
          expandedBody
        );
      }

      void run();
      const stream = bridgeToResponsesSSE(
        events,
        input.model,
        maps.namespace,
        maps.freeform,
        maps.toolSearch,
        undefined,
        2_000,
        {
          hideThinkingSummary: parsed.options.hideThinkingSummary,
          compaction: parsed._compactionRequest,
          onCompletedResponse: (response) =>
            rememberResponseState(expandedBody, response, { force: true, namespace }),
        }
      );
      return wrapped(new Response(stream, { status: 200, headers: SSE_HEADERS }), expandedBody);
    } catch (error) {
      if (error instanceof WebAccountLoginError) login?.invalidate();
      await login?.release();
      if (error instanceof DOMException && error.name === "AbortError" && isInstanceDraining()) {
        return wrapped(canonicalErrorResponse(499, error.message), input.body);
      }
      if (error instanceof WebAccountLoginError) {
        return wrapped(errorResponse(401, error.message, error.code), input.body);
      }
      if (error instanceof ChatGptWebAdapterError) {
        return wrapped(errorResponse(error.status, error.message, error.code), input.body);
      }
      if (error instanceof ChatGptBrowserLaunchError) {
        const status = drainAwareFailureStatus(CHATGPT_BROWSER_LAUNCH_STATUS);
        if (status === 499) {
          return wrapped(canonicalErrorResponse(status, error.message), input.body);
        }
        input.log?.warn?.("CHATGPT_WEB_CODEX", error.message);
        return wrapped(
          errorResponse(status, error.message, CHATGPT_BROWSER_LAUNCH_FAILED),
          input.body
        );
      }
      const message = error instanceof Error ? error.message : error;
      const code =
        error instanceof IncompatibleChatGptWebCodexEffortError
          ? "incompatible_reasoning_effort"
          : undefined;
      input.log?.warn?.("CHATGPT_WEB_CODEX", sanitizeErrorMessage(message));
      return wrapped(errorResponse(400, message, code), input.body);
    }
  }
}
