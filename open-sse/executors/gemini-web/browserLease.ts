// #13382: one Chromium process, a fresh context per request. Contexts are
// not shared, so two accounts never type into the same page. The process
// closes after it has been idle.

export const GEMINI_WEB_BROWSER_IDLE_MS = 60_000;

type Launch = (options: { headless: true }) => Promise<GeminiBrowser>;

export type GeminiBrowser = {
  isConnected?: () => boolean;
  close: () => Promise<void>;
  newContext: (options: unknown) => Promise<unknown>;
};

type Slot = { launch: Launch; browser: GeminiBrowser };

function createBrowserLease() {
  let slot: Slot | null = null;
  let pending: Promise<GeminiBrowser> | null = null;
  let inflight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  function alive(browser: GeminiBrowser): boolean {
    if (typeof browser.isConnected !== "function") return true;
    return browser.isConnected();
  }

  function clearIdle() {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  // #16935: a browser that still has in-flight requests is never closed because the caller
  // passed a different launcher closure, and concurrent cold acquires share one pending launch.
  async function acquire(launch: Launch): Promise<GeminiBrowser> {
    clearIdle();
    if (slot && alive(slot.browser) && (slot.launch === launch || inflight > 0)) {
      inflight += 1;
      return slot.browser;
    }
    if (pending) {
      inflight += 1;
      try {
        return await pending;
      } catch (error) {
        inflight = Math.max(0, inflight - 1);
        throw error;
      }
    }
    const previous = slot?.browser;
    slot = null;
    inflight += 1;
    const launching = (async () => {
      if (previous) await previous.close().catch(() => undefined);
      const browser = await launch({ headless: true });
      slot = { launch, browser };
      return browser;
    })();
    pending = launching;
    try {
      return await launching;
    } catch (error) {
      inflight = Math.max(0, inflight - 1);
      throw error;
    } finally {
      if (pending === launching) pending = null;
    }
  }

  async function release(browser: GeminiBrowser): Promise<void> {
    inflight = Math.max(0, inflight - 1);
    if (inflight > 0 || slot?.browser !== browser) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inflight === 0 && slot?.browser === browser) {
        slot = null;
        void browser.close().catch(() => undefined);
      }
    }, GEMINI_WEB_BROWSER_IDLE_MS);
    idleTimer.unref?.();
  }

  async function reset(): Promise<void> {
    clearIdle();
    inflight = 0;
    pending = null;
    const previous = slot?.browser;
    slot = null;
    if (previous) await previous.close().catch(() => undefined);
  }
  return { acquire, release, reset };
}

const geminiWebBrowserLease = createBrowserLease();
export const geminiTaskBrowserLease = createBrowserLease();
export const acquireGeminiBrowser = geminiWebBrowserLease.acquire;
export const releaseGeminiBrowser = geminiWebBrowserLease.release;
export async function resetGeminiBrowserLeaseForTests() {
  await Promise.all([geminiWebBrowserLease.reset(), geminiTaskBrowserLease.reset()]);
}

// #16935: one launcher per Playwright launch function, so repeated requests share lease identity
// (a replaced launch function, e.g. a test double, still gets its own launcher).
const launchers = new WeakMap<object, Map<string | undefined, Launch>>();

export function getStableLauncher(
  chromium: {
    launch: (options: { headless: true; channel?: string }) => Promise<unknown>;
  },
  channel?: string
): Launch {
  const key = chromium.launch;
  let variants = launchers.get(key);
  if (!variants) {
    variants = new Map();
    launchers.set(key, variants);
  }
  let launcher = variants.get(channel);
  if (!launcher) {
    launcher = (options) =>
      chromium.launch(channel ? { ...options, channel } : options) as Promise<GeminiBrowser>;
    variants.set(channel, launcher);
  }
  return launcher;
}
