import { openChatGptContext, usePersistentCdpProfile } from "./persistent-cdp-context";
/* Adapted from miuuyy/codex-chatgpt-web commit 09877fa21ffdbf20979623ef501046fc02a750d7 (MIT). */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright-core";
import { loadPlaywrightCore } from "../../utils/optionalPlaywrightCore.ts";
import { openManagedChatGptBrowser } from "./browser-runtime";
import type { AppConfig } from "./config";
import { atomicWriteFile } from "./config";
import {
  assertAuthenticatedChatGptPage,
  assertTemporaryChatPage,
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_TEMPORARY_CHAT_URL,
  detectChatGptAccountCapabilities,
} from "./chatgpt-session";
import { readChatGptCodexPicker, type CodexWebPickerModel } from "./codex-picker";
import { ChatGptWebAdapterError } from "./adapters/chatgpt-web/adapter-error";
import type { ChatGptWebAccountCapabilities } from "./chatgpt-web-models";

export type CodexWebBrowserCapabilities = ChatGptWebAccountCapabilities & {
  codexWebModels?: CodexWebPickerModel[];
};

export interface BrowserLoginResult {
  storageStatePath: string;
  accountSurfaceUrl: string;
  solAvailable: boolean;
  proAvailable: boolean;
}

export type BrowserLoginConfig = Pick<
  AppConfig,
  "appName" | "storageStatePath" | "headed" | "proAvailable" | "autoApproveToolCalls"
> & {
  chromeExecutablePath?: string;
  cdpEndpoint?: string;
  regularChat?: boolean;
  proxy?: BrowserContextOptions["proxy"];
};

interface LoginVerificationMarker {
  version: 1;
  authenticated: true;
  verifiedAt: string;
  capabilityProbeVersion?: number;
  solAvailable?: boolean;
  proAvailable?: boolean;
  cookieFingerprint?: string;
  storageStateFingerprint?: string;
  pendingBrowserVerification?: boolean;
  codexWebModels?: CodexWebPickerModel[];
}

/**
 * CDP is explicitly used to attach to an already-running persistent Chrome profile.
 * Creating a new incognito context after attaching discards that profile's cookies,
 * local storage, cache, and Cloudflare browser trust — exactly the state CDP is meant
 * to preserve for this provider.
 */
export async function browserContextForStoredState(
  browser: Browser,
  storageState: NonNullable<BrowserContextOptions["storageState"]>,
  reusePersistentCdpContext: boolean,
  proxy?: BrowserContextOptions["proxy"]
): Promise<{ context: BrowserContext; owned: boolean }> {
  if (!reusePersistentCdpContext) {
    return {
      context: await browser.newContext({ storageState, ...(proxy ? { proxy } : {}) }),
      owned: true,
    };
  }
  const context = browser.contexts()[0];
  if (!context) {
    throw new Error("The CDP Chrome instance did not expose its persistent browser context");
  }
  return { context, owned: false };
}

export function loginVerificationMarkerPath(storageStatePath: string): string {
  return `${storageStatePath}.verified.json`;
}

const CAPABILITY_PROBE_VERSION = 3;

export function writeVerificationMarker(
  storageStatePath: string,
  capabilities: CodexWebBrowserCapabilities
): void {
  let previous: Partial<LoginVerificationMarker> = {};
  try {
    previous = JSON.parse(
      readFileSync(loginVerificationMarkerPath(storageStatePath), "utf8")
    ) as Partial<LoginVerificationMarker>;
  } catch {
    // No prior cookie-injection marker.
  }
  let storageStateFingerprint = previous.storageStateFingerprint;
  try {
    const state = JSON.parse(readFileSync(storageStatePath, "utf8")) as Record<string, unknown>;
    storageStateFingerprint = createHash("sha256").update(JSON.stringify(state)).digest("hex");
  } catch {
    // The caller that owns storage-state validation reports malformed state.
  }
  const marker: LoginVerificationMarker = {
    version: 1,
    authenticated: true,
    verifiedAt: new Date().toISOString(),
    ...capabilities,
    capabilityProbeVersion: CAPABILITY_PROBE_VERSION,
    ...(previous.cookieFingerprint ? { cookieFingerprint: previous.cookieFingerprint } : {}),
    ...(storageStateFingerprint ? { storageStateFingerprint } : {}),
    pendingBrowserVerification: false,
  };
  atomicWriteFile(loginVerificationMarkerPath(storageStatePath), `${JSON.stringify(marker)}\n`);
}

export async function withStoredChatGptBrowserPage<T>(
  config: Pick<BrowserLoginConfig, "chromeExecutablePath" | "cdpEndpoint" | "headed" | "proxy">,
  storageState: NonNullable<BrowserContextOptions["storageState"]>,
  read: (page: Page) => Promise<T>
): Promise<T> {
  const verifierBrowser = await openManagedChatGptBrowser(config, {
    ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain"],
    args: ["--no-first-run", "--no-default-browser-check"],
  });
  try {
    const persistent = usePersistentCdpProfile(config.cdpEndpoint);
    const { context: verifierContext, owned: ownsVerifierContext } = persistent
      ? { context: await openChatGptContext(verifierBrowser, storageState, true), owned: false }
      : await browserContextForStoredState(
          verifierBrowser,
          storageState,
          Boolean(config.cdpEndpoint),
          config.proxy
        );
    let verifierPage: Page | undefined;
    try {
      verifierPage = await verifierContext.newPage();
      return await read(verifierPage);
    } finally {
      if (ownsVerifierContext) await verifierContext.close();
      else await verifierPage?.close().catch(() => {});
    }
  } finally {
    await verifierBrowser.close();
  }
}

export async function readSignedInCodexPicker(page: Page): Promise<CodexWebPickerModel[]> {
  const url = URL.parse(page.url());
  const firstParty = url?.origin === "https://chatgpt.com";
  if (
    firstParty &&
    ((await page
      .locator('#challenge-stage, iframe[src^="https://challenges.cloudflare.com/"]')
      .filter({ visible: true })
      .count()) > 0 ||
      /^just a moment\b/i.test(await page.title()))
  ) {
    throw new ChatGptWebAdapterError(
      "ChatGPT requires a browser security check. No sign-in was attempted.",
      {
        status: 403,
        errorType: "authentication_error",
        code: "chatgpt_browser_challenge",
        retryable: false,
      }
    );
  }
  if (
    !firstParty ||
    /\/(?:auth\/)?(?:login|log-in|signup)(?:\/|$)/i.test(url.pathname) ||
    (await page
      .locator('[data-testid*="login-button"], a[href*="/auth/login"]')
      .filter({ visible: true })
      .count()) > 0 ||
    !(await page.context().cookies("https://chatgpt.com")).some(
      ({ name, value }) => value && /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(name)
    )
  ) {
    throw new ChatGptWebAdapterError(
      "ChatGPT is signed out; paste a fresh cookie or use account sign-in",
      {
        status: 401,
        errorType: "authentication_error",
        code: "chatgpt_web_signed_out",
        retryable: false,
      }
    );
  }
  return readChatGptCodexPicker(page);
}

async function inspectStoredState(
  config: BrowserLoginConfig,
  storageState: NonNullable<BrowserContextOptions["storageState"]>
): Promise<CodexWebBrowserCapabilities & { url: string }> {
  return withStoredChatGptBrowserPage(config, storageState, async (verifierPage) => {
    const target = config.regularChat ? "https://chatgpt.com/" : CHATGPT_TEMPORARY_CHAT_URL;
    if (verifierPage.url() !== target) {
      await verifierPage.goto(target, {
        waitUntil: "load",
        timeout: 60_000,
      });
    }
    console.info("[ChatGPT validation] document loaded");
    if (config.regularChat) {
      const codexWebModels = await readSignedInCodexPicker(verifierPage);
      await assertAuthenticatedChatGptPage(verifierPage);
      return {
        codexWebModels,
        solAvailable: codexWebModels.some(({ id }) => id.endsWith("-sol")),
        proAvailable: codexWebModels.some(({ efforts }) => efforts.includes("max")),
        url: verifierPage.url(),
      };
    }
    await verifierPage
      .locator(CHATGPT_COMPOSER_SELECTOR)
      .first()
      .waitFor({ state: "visible", timeout: 60_000 });
    await assertAuthenticatedChatGptPage(verifierPage);
    await assertTemporaryChatPage(verifierPage);
    return { ...(await detectChatGptAccountCapabilities(verifierPage)), url: verifierPage.url() };
  });
}

export async function inspectBrowserLoginCapabilities(
  config: BrowserLoginConfig
): Promise<CodexWebBrowserCapabilities> {
  if (
    !existsSync(config.storageStatePath) ||
    !existsSync(loginVerificationMarkerPath(config.storageStatePath))
  ) {
    throw new Error("ChatGPT login state is missing");
  }
  const inspected = await inspectStoredState(config, config.storageStatePath);
  writeVerificationMarker(config.storageStatePath, inspected);
  const { url: _url, ...capabilities } = inspected;
  return capabilities;
}

export function storedBrowserLoginCapabilities(
  config: Pick<BrowserLoginConfig, "storageStatePath">
): Partial<CodexWebBrowserCapabilities> {
  if (!browserLoginStateExists(config)) return {};
  try {
    const marker = JSON.parse(
      readFileSync(loginVerificationMarkerPath(config.storageStatePath), "utf8")
    ) as Partial<LoginVerificationMarker>;
    if (marker.capabilityProbeVersion !== CAPABILITY_PROBE_VERSION) return {};
    return {
      ...(typeof marker.solAvailable === "boolean" ? { solAvailable: marker.solAvailable } : {}),
      ...(typeof marker.proAvailable === "boolean" ? { proAvailable: marker.proAvailable } : {}),
      ...(Array.isArray(marker.codexWebModels) ? { codexWebModels: marker.codexWebModels } : {}),
    };
  } catch {
    return {};
  }
}

export async function loginToChatGpt(
  config: AppConfig,
  options: { timeoutMs?: number } = {}
): Promise<BrowserLoginResult> {
  if (!existsSync(config.chromeExecutablePath)) {
    throw new Error(
      `Google Chrome was not found at ${config.chromeExecutablePath}. Pass --chrome with its executable path.`
    );
  }
  const { chromium } = await loadPlaywrightCore();
  const profileDir = join(dirname(config.storageStatePath), "login-profile");
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  process.stdout.write(
    "A normal Chrome window is open. Sign in to ChatGPT, confirm that the composer is visible, then quit this dedicated Chrome instance completely.\n"
  );
  const loginBrowser = spawn(
    config.chromeExecutablePath,
    [
      `--user-data-dir=${profileDir}`,
      "--new-window",
      "--disable-background-mode",
      "--no-first-run",
      "--no-default-browser-check",
      CHATGPT_TEMPORARY_CHAT_URL,
    ],
    { env: process.env, stdio: "ignore" }
  );
  const loginExit = await new Promise<number>((resolveExit, rejectExit) => {
    loginBrowser.once("error", rejectExit);
    loginBrowser.once("exit", (code, signal) => {
      if (signal) rejectExit(new Error(`Normal Chrome login window exited from signal ${signal}`));
      else resolveExit(code ?? 1);
    });
  });
  if (loginExit !== 0)
    throw new Error(`Normal Chrome login window exited with status ${loginExit}`);

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: config.chromeExecutablePath,
    headless: false,
    ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain"],
    args: ["--no-first-run", "--no-default-browser-check"],
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(CHATGPT_TEMPORARY_CHAT_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const composer = page.locator(CHATGPT_COMPOSER_SELECTOR).first();
    try {
      await composer.waitFor({ state: "visible", timeout: options.timeoutMs ?? 60_000 });
    } catch {
      throw new Error("The authenticated ChatGPT page did not produce a visible composer");
    }
    await assertAuthenticatedChatGptPage(page);
    await assertTemporaryChatPage(page);
    const state = await context.storageState();

    const inspected = await inspectStoredState(config, state);
    atomicWriteFile(config.storageStatePath, `${JSON.stringify(state)}\n`);
    writeVerificationMarker(config.storageStatePath, inspected);
    return {
      storageStatePath: config.storageStatePath,
      accountSurfaceUrl: page.url(),
      solAvailable: inspected.solAvailable,
      proAvailable: inspected.proAvailable,
    };
  } finally {
    await context.close();
    if (browserLoginStateExists(config)) rmSync(profileDir, { recursive: true, force: true });
  }
}

export function browserLoginStateExists(
  config: Pick<BrowserLoginConfig, "storageStatePath">
): boolean {
  if (!existsSync(config.storageStatePath)) return false;
  const markerPath = loginVerificationMarkerPath(config.storageStatePath);
  if (!existsSync(markerPath)) return false;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<LoginVerificationMarker>;
    return (
      marker.version === 1 &&
      marker.authenticated === true &&
      marker.pendingBrowserVerification !== true &&
      typeof marker.verifiedAt === "string"
    );
  } catch {
    return false;
  }
}

export async function checkBrowserEngine(config: AppConfig): Promise<void> {
  if (!existsSync(config.chromeExecutablePath))
    throw new Error(`Google Chrome was not found at ${config.chromeExecutablePath}`);
  const { chromium } = await loadPlaywrightCore();
  const browser = await chromium.launch({
    executablePath: config.chromeExecutablePath,
    headless: true,
    args: ["--no-first-run", "--no-default-browser-check"],
  });
  try {
    const page = await browser.newPage();
    await page.goto("about:blank");
    if ((await page.evaluate(() => document.readyState)) !== "complete")
      throw new Error("Browser page did not reach complete state");
  } finally {
    await browser.close();
  }
}
