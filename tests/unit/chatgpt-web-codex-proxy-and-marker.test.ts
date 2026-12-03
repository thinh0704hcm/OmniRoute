import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Browser } from "playwright-core";

import "../_setup/isolateDataDir.ts";
import {
  connectionRuntimePaths,
  ensureConnectionStorageStateFromCredential,
} from "../../open-sse/executors/chatgpt-web-codex/storageState.ts";
import { resolvePlaywrightProxy } from "../../open-sse/services/browserPool.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  borrowWebAccount,
  probeWebAccountLogin,
  stopWebAccountSessions,
  withWebAccountPage,
} from "../../open-sse/utils/webAccountLogin.ts";
import {
  ChatGptBrowserWorker,
  closeChatGptBrowserWorkers,
  resolveBrowserConfig,
} from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";
import {
  browserContextForStoredState,
  loginVerificationMarkerPath,
  storedBrowserLoginCapabilities,
  writeVerificationMarker,
} from "../../open-sse/vendor/codex-chatgpt-web/browser-login.ts";
import { setProxyForLevel, updateSettings } from "../../src/lib/db/settings.ts";

const sampleLoginCredential = `login:${JSON.stringify({
  account: "proxy-test@example.com",
  password: "fixture-password",
  totpSeed: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
})}`;

test("resolveBrowserConfig forwards proxy and separates ChatGptBrowserWorker cache entries by proxy", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omniroute-codex-worker-proxy-"));
  const statePath = join(root, "storage-state.json");
  t.after(async () => {
    await closeChatGptBrowserWorkers();
    rmSync(root, { recursive: true, force: true });
  });

  const baseProvider = {
    adapter: "chatgpt-web" as const,
    baseUrl: "https://chatgpt.com",
    chatgptWeb: {
      storageStatePath: statePath,
      headed: false,
    },
  };

  const directConfig = resolveBrowserConfig(baseProvider);
  assert.equal(directConfig.proxy, undefined);

  const socksProxy = { server: "socks5://127.0.0.1:10854" };
  const tailscaleProxy = { server: "socks5://100.125.80.68:10854" };

  const proxiedConfig = resolveBrowserConfig({
    ...baseProvider,
    chatgptWeb: {
      ...baseProvider.chatgptWeb,
      proxy: socksProxy,
    },
  });
  assert.deepEqual((proxiedConfig as { proxy?: unknown }).proxy, socksProxy);

  const directWorker = ChatGptBrowserWorker.forProvider(baseProvider);
  const proxiedWorker = ChatGptBrowserWorker.forProvider({
    ...baseProvider,
    chatgptWeb: { ...baseProvider.chatgptWeb, proxy: socksProxy },
  });
  const proxiedWorkerSame = ChatGptBrowserWorker.forProvider({
    ...baseProvider,
    chatgptWeb: { ...baseProvider.chatgptWeb, proxy: { ...socksProxy } },
  });
  const tailscaleWorker = ChatGptBrowserWorker.forProvider({
    ...baseProvider,
    chatgptWeb: { ...baseProvider.chatgptWeb, proxy: tailscaleProxy },
  });

  assert.notEqual(proxiedWorker, directWorker);
  assert.equal(proxiedWorkerSame, proxiedWorker);
  assert.notEqual(tailscaleWorker, proxiedWorker);
});

test("browserContextForStoredState forwards proxy to browser.newContext when not reusing persistent CDP", async () => {
  const captured: Array<Record<string, unknown> | undefined> = [];
  const fakeBrowser = {
    newContext: async (options?: Record<string, unknown>) => {
      captured.push(options);
      return {};
    },
    contexts: () => [],
  } as unknown as Browser;

  const storageState = { cookies: [], origins: [] };
  const proxy = { server: "socks5://127.0.0.1:10854", username: "u", password: "p" };

  await (
    browserContextForStoredState as (
      browser: Browser,
      state: typeof storageState,
      reuseCdp: boolean,
      proxy?: typeof proxy
    ) => Promise<unknown>
  )(fakeBrowser, storageState, false, proxy);

  await browserContextForStoredState(fakeBrowser, storageState, false);

  assert.deepEqual(captured[0], { storageState, proxy });
  assert.deepEqual(captured[1], { storageState });
  assert.equal(Object.hasOwn(captured[1] ?? {}, "proxy"), false);
});

test("resolvePlaywrightProxy resolves provider socks5 proxy for chatgpt-web-codex and flows into webAccountLogin entrypoints", async (t) => {
  const previousStorageKey = process.env.STORAGE_ENCRYPTION_KEY;
  process.env.STORAGE_ENCRYPTION_KEY = randomBytes(32).toString("hex");

  await updateSettings({ proxyEnabled: true });
  await setProxyForLevel("provider", "chatgpt-web-codex", {
    type: "socks5",
    host: "127.0.0.1",
    port: 10854,
  });

  t.after(async () => {
    await stopWebAccountSessions();
    await setProxyForLevel("provider", "chatgpt-web-codex", null);
    if (previousStorageKey === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
    else process.env.STORAGE_ENCRYPTION_KEY = previousStorageKey;
  });

  const resolvedProxy = await resolvePlaywrightProxy("chatgpt-web-codex");
  assert.deepEqual(resolvedProxy, { server: "socks5://127.0.0.1:10854" });

  const { chromium } = await loadPatchright();
  const executablePath = chromium.executablePath();
  if (!executablePath || !existsSync(executablePath)) {
    return;
  }

  const oldDisplay = process.env.DISPLAY;
  process.env.DISPLAY = ":fixture";
  const realLaunch = chromium.launch.bind(chromium);
  const recordedContextProxies: unknown[] = [];
  const fixtureHtml = `<!doctype html>
    <div id="prompt-textarea" contenteditable="true" style="min-height:20px">Chat</div>
    <div id="app-shell-sidebar"><nav><div class="group/nav-list">
      <a>1</a><a>2</a><a>3</a><a>4</a>
      <button aria-haspopup="menu" aria-expanded="false" onclick="m.hidden=false;this.setAttribute('aria-expanded','true')"><span><svg></svg></span></button>
    </div></nav></div>
    <div id="m" role="menu" hidden><button id="a-builtin:codex" role="menuitem" onclick="m.hidden=true;c.hidden=false">Codex</button></div>
    <div id="c" hidden>
      <div contenteditable="true" data-codex-composer="true" style="min-height:20px"></div>
      <button data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="pm" aria-expanded="false" onclick="pm.hidden=false;this.setAttribute('aria-expanded','true')">
        <span class="ModelPickerTriggerModelGroup-f">GPT-6.2 Sol</span>
      </button>
      <div id="pm" role="menu" hidden>
        <button role="menuitemradio" aria-checked="true">GPT-6.2 Sol</button>
        <button role="menuitemradio" aria-checked="false">Light</button>
      </div>
    </div>`;

  t.mock.method(chromium, "launch", async (options?: Record<string, unknown>) => {
    const { proxy: _ignoredProxy, ...launchOpts } = options ?? {};
    const browser = await realLaunch({ ...launchOpts, executablePath, headless: true });
    const origNewContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (ctxOpts?: Record<string, unknown>) => {
      recordedContextProxies.push(ctxOpts?.proxy);
      const { proxy: _ctxProxy, ...rest } = ctxOpts ?? {};
      const context = await origNewContext(rest);
      await context.route("**/*", async (route) => {
        const u = new URL(route.request().url());
        if (u.origin === "https://chatgpt.com") {
          await context.addCookies([
            {
              name: "__Secure-next-auth.session-token",
              value: "fixture",
              domain: "chatgpt.com",
              path: "/",
              httpOnly: true,
              secure: true,
              sameSite: "Lax",
            },
          ]);
          if (u.pathname === "/auth/login") {
            return route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><div id="prompt-textarea" contenteditable="true">Ready</div><script>location.replace("https://chatgpt.com/");</script>`,
            });
          }
          return route.fulfill({ contentType: "text/html", body: fixtureHtml });
        }
        return route.abort();
      });
      return context;
    });
    return browser;
  });

  t.after(() => {
    if (oldDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = oldDisplay;
  });

  await probeWebAccountLogin("chatgpt-web-codex", sampleLoginCredential);
  await stopWebAccountSessions();

  const session = await borrowWebAccount(
    "chatgpt-web-codex",
    "conn-proxy-borrow",
    sampleLoginCredential
  );
  await session.release();
  await stopWebAccountSessions();

  const pageValue = await withWebAccountPage(
    "chatgpt-web-codex",
    "conn-proxy-page",
    sampleLoginCredential,
    {},
    async () => "ok"
  );
  assert.equal(pageValue, "ok");

  assert.equal(recordedContextProxies.length, 3);
  for (const proxy of recordedContextProxies) {
    assert.deepEqual(proxy, { server: "socks5://127.0.0.1:10854" });
  }
});

test("ensureConnectionStorageStateFromCredential preserves verified capabilities on cookie rotation and clears when pending verification", () => {
  const previousDataDir = process.env.DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), "omniroute-codex-marker-preserve-"));
  try {
    process.env.DATA_DIR = root;
    const connectionId = "conn-marker-preserve";
    const makeState = (sessionValue: string) => ({
      cookies: [
        {
          name: "__Secure-next-auth.session-token",
          value: sessionValue,
          domain: ".chatgpt.com",
          path: "/",
          expires: -1,
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        },
      ],
      origins: [],
    });

    const statePath = ensureConnectionStorageStateFromCredential(connectionId, {
      storageState: makeState("token-v1"),
      requiresBrowserVerification: false,
    });
    assert.equal(statePath, connectionRuntimePaths(connectionId).storageStatePath);

    writeVerificationMarker(statePath, { solAvailable: true, proAvailable: false });
    const markerPath = loginVerificationMarkerPath(statePath);
    assert.equal(existsSync(markerPath), true);
    const beforeRotation = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    assert.equal(beforeRotation.solAvailable, true);
    assert.equal(beforeRotation.proAvailable, false);
    assert.equal(typeof beforeRotation.capabilityProbeVersion, "number");
    assert.deepEqual(storedBrowserLoginCapabilities({ storageStatePath: statePath }), {
      solAvailable: true,
      proAvailable: false,
    });

    ensureConnectionStorageStateFromCredential(connectionId, {
      storageState: makeState("token-v2"),
      requiresBrowserVerification: false,
    });

    const afterRotation = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    assert.notEqual(afterRotation.storageStateFingerprint, beforeRotation.storageStateFingerprint);
    assert.equal(afterRotation.authenticated, true);
    assert.equal(afterRotation.pendingBrowserVerification, false);
    assert.equal(afterRotation.solAvailable, true);
    assert.equal(afterRotation.proAvailable, false);
    assert.equal(afterRotation.capabilityProbeVersion, beforeRotation.capabilityProbeVersion);
    assert.deepEqual(storedBrowserLoginCapabilities({ storageStatePath: statePath }), {
      solAvailable: true,
      proAvailable: false,
    });

    // Existing malformed or unverified marker fallback sanity: pending verification clears capabilities.
    ensureConnectionStorageStateFromCredential(connectionId, {
      storageState: makeState("token-v3"),
      requiresBrowserVerification: true,
    });
    const afterPending = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    assert.equal(afterPending.authenticated, false);
    assert.equal(afterPending.pendingBrowserVerification, true);
    assert.equal(afterPending.solAvailable, undefined);
    assert.equal(afterPending.proAvailable, undefined);
    assert.equal(afterPending.capabilityProbeVersion, undefined);
    assert.deepEqual(storedBrowserLoginCapabilities({ storageStatePath: statePath }), {});

    // Even if writeFileSync leaves stale corrupt marker, Ensure rebuilds cleanly.
    writeFileSync(markerPath, "{corrupt json");
    ensureConnectionStorageStateFromCredential(connectionId, {
      storageState: makeState("token-v4"),
      requiresBrowserVerification: false,
    });
    const rebuilt = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    assert.equal(rebuilt.authenticated, true);
    assert.equal(rebuilt.pendingBrowserVerification, false);
  } finally {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});
