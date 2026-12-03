import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Locator,
  Page,
} from "playwright-core";
import { chatGptWebCodexRuntimeHeaded } from "@/shared/constants/chatgptWebCodex";
import { isTestContext, resolveDataDir } from "@/lib/dataPaths";
import { decrypt, encrypt, isEncryptionEnabled, looksEncrypted } from "@/lib/db/encryption";
import { isGeminiTaskModeActive, selectGeminiTaskMode } from "../executors/gemini-web/taskMode.ts";
import { CHATGPT_COMPOSER_SELECTOR } from "../vendor/codex-chatgpt-web/chatgpt-session.ts";
import {
  dismissChatGptPaymentDialogIfPresent,
  readChatGptCodexPicker,
} from "../vendor/codex-chatgpt-web/codex-picker.ts";
import { openManagedChatGptBrowser } from "../vendor/codex-chatgpt-web/browser-runtime.ts";
import { decodeWebAccountCredentials, type WebAccountProvider } from "./webAccountCredentials.ts";
import { webAccountTotp, WEB_ACCOUNT_TOTP_PERIOD_MS } from "./webAccountTotp.ts";

const CHATGPT_ORIGIN = "https://chatgpt.com";
const GEMINI_ORIGIN = "https://gemini.google.com";
const OPENAI_LOGIN_ORIGIN = "https://auth.openai.com";
const GOOGLE_LOGIN_ORIGIN = "https://accounts.google.com";
const GOOGLE_TRANSIT_ORIGIN = /^https:\/\/(?:accounts\.youtube\.com|(?:www|gds)\.google\.com)$/i;
const EMAIL_INPUT =
  'input[type="email"], input[autocomplete~="username"], input[name="identifier"]';
const PASSWORD_INPUT = 'input[type="password"], input[autocomplete~="current-password"]';
const OTP_INPUT =
  'input[name="totpPin"], input[autocomplete~="one-time-code"], input[name="code"], input[name="otp"]';
const GEMINI_URL = `${GEMINI_ORIGIN}/app`;
const GEMINI_SIGN_IN = [
  'a[href^="https://accounts.google.com/ServiceLogin" i]',
  'a[href^="https://accounts.google.com/signin" i]',
  'a[href^="https://accounts.google.com/v3/signin/" i]',
  "gem-button.mavatar-sign-in-button",
  '[data-test-id="mode-picker-sign-in-button"]',
]
  .map((selector) => `${selector}:not(:is(model-response, user-query) *)`)
  .join(", ");
const LOGIN_TIMEOUT_MS = 60_000;
const PHONE_TIMEOUT_MS = 180_000;
const TOTP_RETRY_BACKOFF_MS = 60_000;
const IDLE_TIMEOUT_MS = 30 * 60_000;
// A submitted step can keep the same page busy while the provider verifies it.
const SUBMIT_SETTLE_MS = 15_000;

export class WebAccountLoginError extends Error {
  readonly code = "web_account_login_required";

  constructor(
    message: string,
    readonly reason:
      | "needs_sign_in"
      | "in_flight"
      | "backoff"
      | "denied"
      | "expired"
      | "timed_out"
      | "aborted"
      | "challenge"
      | "wrong_origin"
      | "picker_unavailable" = "expired"
  ) {
    super(message);
  }
}

// The account is signed in; only the Codex picker read failed, so keep the session and say why.
export function codexPickerReadError(cause: unknown): WebAccountLoginError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new WebAccountLoginError(
    `Signed in, but the ChatGPT Codex model picker could not be read: ${detail}`,
    "picker_unavailable"
  );
}

export type WebAccountLoginOptions = {
  chromeExecutablePath?: string;
  proxy?: BrowserContextOptions["proxy"];
};

type PhoneApprovalOptions = {
  allowPhoneApproval?: boolean;
  onPhoneApproval?: (matchNumber?: string) => void;
};

type ProbeOptions = WebAccountLoginOptions &
  PhoneApprovalOptions & { signal?: AbortSignal; restoreOnly?: boolean };

export type WebAccountSession = {
  id: string;
  browser: Browser;
  context: BrowserContext;
};

type Slot = {
  session: Promise<WebAccountSession>;
  stop: AbortController;
  configuration: string;
  users: number;
  ready: boolean;
  invalidated: boolean;
  save?: Promise<void>;
  idle?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  retired: boolean;
};
// Route handlers and the executor can be loaded in separate Next.js bundles.
const runtimeKey = Symbol.for("omniroute.webAccountLogin");
const runtimeGlobal = globalThis as typeof globalThis & {
  [runtimeKey]?: {
    sessionKey: Buffer;
    slots: Map<string, Slot>;
    ownedSlots: Set<Slot>;
    starting: Set<string>;
    totpBackoff: Map<string, number>;
  };
};
const { sessionKey, slots, ownedSlots, starting, totpBackoff } = (runtimeGlobal[runtimeKey] ??= {
  sessionKey: randomBytes(32),
  slots: new Map(),
  ownedSlots: new Set(),
  starting: new Set(),
  totpBackoff: new Map(),
});

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type SessionFile = { directory: string; path: string; binding: string };

function sessionFile(account: string, credential: string): SessionFile | undefined {
  if ((isTestContext() && !process.env.DATA_DIR) || !isEncryptionEnabled()) return;
  const secret = process.env.STORAGE_ENCRYPTION_KEY;
  if (!secret) return;
  const digest = (value: string) => createHmac("sha256", secret).update(value).digest("hex");
  const directory = join(resolveDataDir(), "web-account-sessions");
  return {
    directory,
    path: join(directory, digest(`web-account/slot:${account}`)),
    binding: digest(`web-account/state:${account}:${credential}`),
  };
}

function readSession(file: SessionFile | undefined): StorageState | undefined {
  if (!file) return;
  try {
    const ciphertext = readFileSync(file.path, "utf8");
    if (!looksEncrypted(ciphertext)) return;
    const plaintext = decrypt(ciphertext, { quiet: true });
    if (!plaintext) return;
    const { binding, state } = JSON.parse(plaintext);
    if (binding === file.binding) return state;
  } catch {
    // Treat an absent or unreadable snapshot as needing sign-in.
  }
}

function dropSession(file: SessionFile | undefined) {
  if (!file || !readSession(file)) return;
  try {
    unlinkSync(file.path);
  } catch {
    // Another verifier may already have removed the expired snapshot.
  }
}

function writeSession(file: SessionFile, state: StorageState) {
  const previous = readSession(file);
  if (previous && JSON.stringify(previous) === JSON.stringify(state)) return;
  const ciphertext = encrypt(JSON.stringify({ binding: file.binding, state }));
  if (!ciphertext || !looksEncrypted(ciphertext)) return;
  const temporary = `${file.path}.${randomUUID()}`;
  mkdirSync(file.directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, ciphertext, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file.path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The atomic rename normally consumed the file.
    }
  }
}

function needsSignIn() {
  return new WebAccountLoginError(
    "The browser account needs sign in. Use Account sign-in on this connection.",
    "needs_sign_in"
  );
}

function originOf(page: Page): string {
  return URL.parse(page.url())?.origin ?? "";
}

function visible(locator: Locator): Locator {
  return locator.filter({ visible: true }).first();
}

export async function loginCookiePresent(
  context: BrowserContext,
  provider: WebAccountProvider
): Promise<boolean> {
  const cookies = await context.cookies(
    provider === "chatgpt-web-codex" ? CHATGPT_ORIGIN : GEMINI_URL
  );
  return cookies.some(
    ({ name, value }) =>
      value &&
      (provider === "chatgpt-web-codex"
        ? /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(name)
        : name === "__Secure-1PSID")
  );
}

export async function assertGeminiTaskPageSignedIn(page: Page) {
  if (originOf(page) !== GEMINI_ORIGIN || (await visible(page.locator(GEMINI_SIGN_IN)).count())) {
    throw new WebAccountLoginError("The Gemini account session expired.");
  }
}

export async function waitForGeminiTaskComposer(page: Page) {
  await assertGeminiTaskPageSignedIn(page);
  try {
    return await page.waitForSelector(".ql-editor, [contenteditable='true']", { timeout: 10_000 });
  } catch (error) {
    // The app can finish redirecting or render its sign-in link while the composer is loading.
    await assertGeminiTaskPageSignedIn(page).catch((cause: unknown) => {
      if (cause instanceof WebAccountLoginError) throw cause;
    });
    throw error;
  }
}

export async function assertWebAccountPageSignedIn(page: Page, provider: WebAccountProvider) {
  if (provider === "gemini-web-task") {
    await assertGeminiTaskPageSignedIn(page);
    if (!(await loginCookiePresent(page.context(), provider))) {
      throw new WebAccountLoginError("The Gemini account session expired.");
    }
    return;
  }
  const login = '[data-testid*="login-button"], a[href*="/auth/login"]';
  if (
    originOf(page) !== CHATGPT_ORIGIN ||
    !(await loginCookiePresent(page.context(), provider)) ||
    (await visible(page.locator(login)).count()) > 0
  ) {
    throw new WebAccountLoginError("The ChatGPT account session expired.");
  }
}

async function fillAndContinue(page: Page, origin: string, field: Locator, value: string) {
  if (originOf(page) !== origin)
    throw new WebAccountLoginError(
      "The provider changed the sign-in page before credentials could be entered.",
      "wrong_origin"
    );
  try {
    await field.fill(value, { timeout: 5_000 });
    if (originOf(page) !== origin) {
      throw new WebAccountLoginError(
        "The provider changed the sign-in page before credentials could be submitted.",
        "wrong_origin"
      );
    }
    const next = visible(
      page.getByRole("button", { name: /^(?:next|continue|verify|sign in|log in)$/i })
    );
    if (await next.count()) await next.click({ timeout: 5_000 });
    else await field.press("Enter", { timeout: 5_000 });
  } catch (error) {
    if (error instanceof WebAccountLoginError) throw error;
    throw new WebAccountLoginError("The sign-in form could not be submitted.", "challenge");
  }
}

function stopAtChallenge(message: string): never {
  throw new WebAccountLoginError(message, "challenge");
}

/** Drive recognized first-party forms; phone approval is a read-only wait. */
export async function signInWebAccountPage(
  page: Page,
  provider: WebAccountProvider,
  credential: string,
  signal?: AbortSignal,
  { allowPhoneApproval = false, onPhoneApproval }: PhoneApprovalOptions = {}
) {
  const { account, password, totpSeed } = decodeWebAccountCredentials(credential);
  const gemini = provider === "gemini-web-task";
  const loginOrigin = gemini ? GOOGLE_LOGIN_ORIGIN : OPENAI_LOGIN_ORIGIN;
  const entry = gemini
    ? `${GOOGLE_LOGIN_ORIGIN}/ServiceLogin?continue=${encodeURIComponent(GEMINI_URL)}&hl=en`
    : `${CHATGPT_ORIGIN}/auth/login`;
  signal?.throwIfAborted();
  await page.goto(entry, { waitUntil: "domcontentloaded", timeout: 20_000 });
  let deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let waitingForPhone = false;
  let reportedNumber: string | undefined;
  let unknownSince = 0;
  let submittedAt = Date.now();
  let entryRetries = 0;
  let paymentDismissedAt = 0;
  let transitSince = 0;
  const fields = new Set<string>();
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const url = URL.parse(page.url());
    const origin = url?.origin;
    if (origin === (gemini ? GEMINI_ORIGIN : CHATGPT_ORIGIN)) {
      transitSince = 0;
      if (
        !gemini &&
        paymentDismissedAt === 0 &&
        (await dismissChatGptPaymentDialogIfPresent(page))
      ) {
        paymentDismissedAt = Date.now();
        await wait(250, undefined, { signal });
      }
      if (await loginCookiePresent(page.context(), provider)) {
        const composer = visible(
          page.locator(gemini ? '.ql-editor[contenteditable="true"]' : CHATGPT_COMPOSER_SELECTOR)
        );
        if (await composer.count()) return;
        if (
          !gemini &&
          paymentDismissedAt > 0 &&
          !/\/(?:auth\/)?(?:login|log-in|signup)(?:\/|$)/i.test(url?.pathname ?? "") &&
          Date.now() - paymentDismissedAt >= 2_000
        ) {
          return;
        }
      }
      if (!gemini && fields.has("account") && !fields.has("password")) {
        // ChatGPT can refuse the email step with a generic message and keep the same page.
        const text = await page
          .locator("body")
          .innerText({ timeout: 2_000 })
          .catch(() => "");
        if (/couldn.t sign you in|could not sign you in/i.test(text)) {
          if (entryRetries >= 1) {
            stopAtChallenge(
              "ChatGPT refused the sign-in from this browser. Wait a few minutes and try again."
            );
          }
          entryRetries += 1;
          await wait(3_000, undefined, { signal });
          await page.goto(entry, { waitUntil: "domcontentloaded", timeout: 20_000 });
          fields.clear();
          unknownSince = 0;
          submittedAt = Date.now();
          continue;
        }
      }
      if (!gemini && !fields.has("account")) {
        // ChatGPT now hosts the email step on chatgpt.com/auth/login itself.
        const email = visible(page.locator(EMAIL_INPUT));
        if (await email.count()) {
          fields.add("entry");
          fields.add("account");
          await fillAndContinue(page, CHATGPT_ORIGIN, email, account);
          unknownSince = 0;
          submittedAt = Date.now();
          await wait(250, undefined, { signal });
          continue;
        }
      }
      if (!gemini && !fields.has("entry")) {
        const signIn = visible(
          page
            .getByRole("button", { name: /^(?:log in|sign in)$/i })
            .or(page.getByRole("link", { name: /^(?:log in|sign in)$/i }))
        );
        if ((await signIn.count()) && originOf(page) === CHATGPT_ORIGIN) {
          fields.add("entry");
          await signIn.click({ timeout: 5_000 });
        }
      }
    } else if (origin === loginOrigin) {
      transitSince = 0;
      const path = url?.pathname ?? "";
      const pageText = await page.locator("body").innerText({ timeout: 2_000 });
      if (originOf(page) !== loginOrigin) continue;
      if (
        /sign.in request (?:was )?(?:denied|rejected|declined)|you (?:denied|rejected|declined) (?:the |this )?(?:sign.in|request)/i.test(
          pageText
        )
      ) {
        throw new WebAccountLoginError("The phone sign-in request was denied.", "denied");
      }
      if (/sign.in request (?:has )?expired|approval request (?:has )?expired/i.test(pageText)) {
        throw new WebAccountLoginError("The phone sign-in request expired.", "expired");
      }
      if (/browser or app may not be secure|browser (?:is |isn.t )?not secure/i.test(pageText)) {
        stopAtChallenge(
          "The provider rejected this browser as insecure. Sign in with the provider directly."
        );
      }
      if (
        /\/challenge\/(?:recaptcha|captcha)(?:\/|$)/.test(path) ||
        /verify (?:that )?you(?:[’']re| are) (?:a )?human|unusual activity/i.test(pageText)
      ) {
        stopAtChallenge(
          "The provider requires a CAPTCHA or identity challenge. Sign in with the provider directly."
        );
      }
      if (
        gemini &&
        /\/challenge\/(?:dp|az)(?:\/|$)/.test(path) &&
        fields.has("password") &&
        /check your (?:phone|android(?: phone)?|iphone|ipad|pixel|samsung|device)|tap yes\b|open the (?:gmail|google|youtube) app|google sent (?:a )?notification/i.test(
          pageText
        )
      ) {
        if (!allowPhoneApproval) {
          stopAtChallenge(
            "Google requires phone approval. Use Account sign-in on this connection."
          );
        }
        const standaloneNumbers = pageText.match(/^\s*\d{1,3}\s*$/gm) ?? [];
        const number =
          /\b(?:tap|select|match|choose)\s+(?:the number\s+)?(\d{1,3})\b/i.exec(pageText)?.[1] ??
          (standaloneNumbers.length === 1 ? standaloneNumbers[0].trim() : undefined);
        unknownSince = 0;
        if (!waitingForPhone) {
          waitingForPhone = true;
          deadline = Date.now() + PHONE_TIMEOUT_MS;
          reportedNumber = number;
          onPhoneApproval?.(number);
        } else if (number && !reportedNumber) {
          reportedNumber = number;
          onPhoneApproval?.(number);
        }
        await wait(Math.min(250, Math.max(0, deadline - Date.now())), undefined, { signal });
        continue;
      }
      if (!gemini && fields.has("account") && !fields.has("password") && !fields.has("choice")) {
        // Passwordless email codes are offered first; prefer the password path when available.
        const choice = visible(
          page
            .getByRole("button", { name: /^continue with password$/i })
            .or(page.getByRole("link", { name: /^continue with password$/i }))
        );
        if (await choice.count()) {
          fields.add("choice");
          await choice.click({ timeout: 5_000 });
          unknownSince = 0;
          submittedAt = Date.now();
          await wait(250, undefined, { signal });
          continue;
        }
      }
      if (!gemini && /check your (?:email|inbox)|code (?:we )?sent to your email/i.test(pageText)) {
        stopAtChallenge(
          "ChatGPT requires an email verification code. Sign in with ChatGPT directly."
        );
      }
      if (
        !gemini &&
        fields.has("password") &&
        /check your (?:phone|device)|approve (?:this|the) sign.in/i.test(pageText)
      ) {
        stopAtChallenge("ChatGPT requires a push approval. Sign in with ChatGPT directly.");
      }
      const email = visible(page.locator(EMAIL_INPUT));
      const passwordField = visible(page.locator(PASSWORD_INPUT));
      const code = visible(page.locator(OTP_INPUT));
      const authenticator =
        url?.pathname.includes("/challenge/totp") ||
        (await visible(page.locator('input[name="totpPin"]')).count()) > 0 ||
        (await visible(page.getByText(/authenticator app|authentication app/i)).count()) > 0;
      if (!waitingForPhone && !fields.has("account") && (await email.count())) {
        fields.add("account");
        await fillAndContinue(page, loginOrigin, email, account);
        unknownSince = 0;
        submittedAt = Date.now();
      } else if (!waitingForPhone && !fields.has("password") && (await passwordField.count())) {
        fields.add("password");
        await fillAndContinue(page, loginOrigin, passwordField, password);
        unknownSince = 0;
        submittedAt = Date.now();
      } else if (!waitingForPhone && !fields.has("totp") && authenticator && (await code.count())) {
        if (!totpSeed)
          stopAtChallenge(
            "The provider requires an authenticator app code. Add a 2FA secret or sign in directly."
          );
        fields.add("totp");
        const remaining = WEB_ACCOUNT_TOTP_PERIOD_MS - (Date.now() % WEB_ACCOUNT_TOTP_PERIOD_MS);
        if (remaining < 5_000) await wait(remaining + 250, undefined, { signal });
        signal?.throwIfAborted();
        await fillAndContinue(page, loginOrigin, code, webAccountTotp(totpSeed));
        unknownSince = 0;
        submittedAt = Date.now();
      } else {
        if (
          !gemini &&
          !fields.has("account") &&
          !(await email.count()) &&
          /continue with google|sign in with google/i.test(pageText)
        ) {
          stopAtChallenge(
            "ChatGPT requires Google SSO for this sign-in. Sign in with ChatGPT directly."
          );
        }
        if (
          fields.has("password") &&
          !fields.has("totp") &&
          /(?:incorrect|wrong|invalid) (?:email(?: address)? or )?password/i.test(pageText)
        ) {
          stopAtChallenge("The provider rejected the account password. Check the credentials.");
        }
        if (
          fields.has("totp") &&
          /(?:incorrect|wrong|invalid) (?:one.time |verification |authentication )?code|code (?:is |was )?(?:incorrect|invalid)/i.test(
            pageText
          )
        ) {
          stopAtChallenge("The provider rejected the authenticator code. Check the 2FA secret.");
        }
        unknownSince ||= Date.now();
        if (Date.now() - unknownSince >= 2_000 && Date.now() - submittedAt >= SUBMIT_SETTLE_MS) {
          stopAtChallenge(
            "The provider showed an unsupported sign-in challenge. Sign in with the provider directly."
          );
        }
      }
    } else if (origin && origin !== "null") {
      if (gemini && GOOGLE_TRANSIT_ORIGIN.test(origin)) {
        transitSince ||= Date.now();
        if (Date.now() - transitSince < SUBMIT_SETTLE_MS) {
          await wait(250, undefined, { signal });
          continue;
        }
      }
      if (!gemini && origin === GOOGLE_LOGIN_ORIGIN) {
        stopAtChallenge(
          "ChatGPT requires Google SSO for this sign-in. Sign in with ChatGPT directly."
        );
      }
      throw new WebAccountLoginError(
        "The provider redirected to an unsupported sign-in page.",
        "wrong_origin"
      );
    }
    await wait(250, undefined, { signal });
  }
  if (page.frames().some((frame) => frame.url().startsWith("https://challenges.cloudflare.com/"))) {
    stopAtChallenge(
      "The provider kept showing a human verification check. Sign in with the provider directly."
    );
  }
  throw new WebAccountLoginError(
    waitingForPhone
      ? "Phone approval timed out. Start Account sign-in again."
      : "The provider did not complete password and authenticator sign-in. Check the credentials or sign in directly.",
    "timed_out"
  );
}

async function startSession(
  provider: WebAccountProvider,
  credential: string,
  options: ProbeOptions,
  headed: boolean,
  stored: StorageState | undefined,
  signal: AbortSignal
): Promise<WebAccountSession> {
  signal.throwIfAborted();
  const browser = await openManagedChatGptBrowser({
    headed,
    chromeExecutablePath: options.chromeExecutablePath,
  });
  const abort = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      locale: "en-US",
      proxy: options.proxy,
      storageState: stored,
    });
    const page = await context.newPage();
    try {
      if (stored) {
        const response = await page.goto(
          provider === "gemini-web-task" ? GEMINI_URL : CHATGPT_ORIGIN,
          {
            waitUntil: "domcontentloaded",
            timeout: 20_000,
          }
        );
        if (response?.status() === 401) {
          throw new WebAccountLoginError("The browser account session expired. Sign in again.");
        }
        await assertWebAccountPageSignedIn(page, provider);
      } else {
        await signInWebAccountPage(page, provider, credential, signal, options);
      }
      return { id: randomUUID(), browser, context };
    } finally {
      await page.close().catch(() => {});
    }
  } catch (error) {
    await browser.close().catch(() => {});
    if (signal.aborted) throw new WebAccountLoginError("The sign-in was aborted.", "aborted");
    if (error instanceof WebAccountLoginError) throw error;
    throw new WebAccountLoginError(
      "The browser account session could not be verified.",
      "challenge"
    );
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function verifyGeminiTaskPage(page: Page): Promise<void> {
  await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await assertWebAccountPageSignedIn(page, "gemini-web-task");
  await waitForGeminiTaskComposer(page);
  const taskActive = await isGeminiTaskModeActive(await selectGeminiTaskMode(page));
  await assertWebAccountPageSignedIn(page, "gemini-web-task");
  if (!taskActive) {
    throw new Error("Gemini did not expose an active Task Mode for this account.");
  }
}

const WEB_ACCOUNT_PROXY_PROVIDER: Record<WebAccountProvider, string> = {
  "gemini-web-task": "gemini-web",
  "chatgpt-web-codex": "chatgpt-web-codex",
};

async function withResolvedWebAccountProxy<T extends WebAccountLoginOptions>(
  provider: WebAccountProvider,
  options: T
): Promise<T> {
  if (options.proxy) return options;
  const { resolvePlaywrightProxy } = await import("../services/browserPool.ts");
  const proxy = await resolvePlaywrightProxy(WEB_ACCOUNT_PROXY_PROVIDER[provider]);
  return proxy ? { ...options, proxy } : options;
}

export async function probeWebAccountLogin(
  provider: WebAccountProvider,
  credential: string,
  options: ProbeOptions = {},
  _connectionId?: string
) {
  options = await withResolvedWebAccountProxy(provider, options);
  const read = async (page: Page) => {
    if (provider === "gemini-web-task") {
      await verifyGeminiTaskPage(page);
      return undefined;
    }
    await page.goto(`${CHATGPT_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await assertWebAccountPageSignedIn(page, provider);
    const codexWebModels = await readChatGptCodexPicker(page).catch((cause: unknown) => {
      const error = codexPickerReadError(cause);
      console.warn(`[web-account-login] ${provider}: ${error.message}`);
      throw error;
    });
    return {
      codexWebModels,
      solAvailable: codexWebModels.some(({ id }) => id.endsWith("-sol")),
      proAvailable: codexWebModels.some(({ efforts }) => efforts.includes("max")),
    };
  };
  return withSessionPage(provider, credential, options, read);
}

function closeSlot(slot: Slot): Promise<void> {
  return (slot.closing ??= (async () => {
    slot.stop.abort();
    try {
      await slot.save;
      const session = await slot.session;
      await session.browser.close();
    } catch {
      // A browser that failed to initialize needs no cleanup here.
    } finally {
      ownedSlots.delete(slot);
    }
  })());
}

function retire(key: string, slot: Slot): void {
  slot.retired = true;
  clearTimeout(slot.idle);
  if (slots.get(key) === slot) slots.delete(key);
  if (!slot.users) void closeSlot(slot);
}

export async function stopWebAccountSessions(): Promise<void> {
  const owned = [...ownedSlots];
  slots.clear();
  for (const slot of owned) {
    slot.retired = true;
    clearTimeout(slot.idle);
  }
  await Promise.all(owned.map(closeSlot));
}

export async function borrowWebAccount(
  provider: WebAccountProvider,
  _connectionId: string,
  credential: string,
  options: WebAccountLoginOptions = {}
) {
  if (provider === "chatgpt-web-codex") {
    options = await withResolvedWebAccountProxy(provider, options);
  }
  return borrow(provider, credential, options);
}

async function borrow(
  provider: WebAccountProvider,
  credential: string,
  options: ProbeOptions
): Promise<WebAccountSession & { release(persist?: boolean): Promise<void>; invalidate(): void }> {
  const { account, totpSeed } = decodeWebAccountCredentials(credential);
  const headed = provider !== "chatgpt-web-codex" || chatGptWebCodexRuntimeHeaded();
  const identity = JSON.stringify([provider, account.toLowerCase()]);
  const sign = (value: string) => createHmac("sha256", sessionKey).update(value).digest("hex");
  const key = sign(identity);
  const configuration = sign(
    JSON.stringify([credential, options.chromeExecutablePath, options.proxy, headed])
  );
  const inFlight = () =>
    new WebAccountLoginError("A sign-in for this account is already in progress.", "in_flight");
  const file = sessionFile(identity, credential);
  let slot = slots.get(key);
  if (starting.has(key) || (slot && !slot.ready)) throw inFlight();
  if (slot && slot.configuration !== configuration) {
    if (slot.users) throw inFlight();
    retire(key, slot);
    await closeSlot(slot);
    slot = slots.get(key);
    if (slot) throw inFlight();
  }
  if (!slot) {
    const stored = readSession(file);
    if (!stored && (options.restoreOnly || (!totpSeed && !options.allowPhoneApproval))) {
      throw needsSignIn();
    }
    const backoff = totpBackoff.get(key) ?? 0;
    if (!stored && totpSeed && backoff > Date.now()) {
      throw new WebAccountLoginError(
        "A sign-in for this account recently failed. Wait one minute before trying again.",
        "backoff"
      );
    }
    totpBackoff.delete(key);
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
    starting.add(key);
    const current: Slot = {
      session: startSession(provider, credential, options, headed, stored, signal)
        .then((session) => {
          current.ready = true;
          return session;
        })
        .catch((error: unknown) => {
          if (error instanceof WebAccountLoginError && error.reason === "expired")
            dropSession(file);
          if (totpSeed && !stored && !signal.aborted) {
            const retryAt = Date.now() + TOTP_RETRY_BACKOFF_MS;
            totpBackoff.set(key, retryAt);
            setTimeout(() => {
              if (totpBackoff.get(key) === retryAt) totpBackoff.delete(key);
            }, TOTP_RETRY_BACKOFF_MS).unref();
          }
          throw error;
        })
        .finally(() => starting.delete(key)),
      stop,
      configuration,
      users: 0,
      ready: false,
      invalidated: false,
      retired: false,
    };
    slot = current;
    slots.set(key, slot);
    ownedSlots.add(slot);
  }
  clearTimeout(slot.idle);
  slot.users += 1;
  const current = slot;
  let released = false;
  const invalidate = () => {
    current.invalidated = true;
    dropSession(file);
    retire(key, current);
  };
  const release = async (persist = true) => {
    if (released) return;
    released = true;
    current.users -= 1;
    if (persist && file && current.ready && !current.invalidated) {
      current.save = (current.save ?? Promise.resolve())
        .then(async () => {
          const session = await current.session;
          if (current.invalidated || !session.browser.isConnected()) return;
          if (!(await loginCookiePresent(session.context, provider))) {
            invalidate();
            return;
          }
          const state = await session.context.storageState();
          const domain =
            provider === "gemini-web-task"
              ? /^(?:\.?google\.com|\.?accounts\.google\.com|\.?gemini\.google\.com)$/i
              : /^(?:\.?chatgpt\.com|\.?openai\.com|\.?auth\.openai\.com)$/i;
          if (!current.invalidated) {
            writeSession(file, {
              cookies: state.cookies.filter((cookie) => domain.test(cookie.domain)),
              origins: state.origins.filter(
                ({ origin }) =>
                  origin === (provider === "gemini-web-task" ? GEMINI_ORIGIN : CHATGPT_ORIGIN)
              ),
            });
          }
        })
        .catch(() => {
          // Never log browser state or replace the caller's result with a storage failure.
        });
    }
    if (!current.users) {
      if (current.retired) retire(key, current);
      else {
        current.idle = setTimeout(() => retire(key, current), IDLE_TIMEOUT_MS);
        current.idle.unref?.();
      }
    }
    await current.save;
  };
  try {
    const session = await current.session;
    current.stop.signal.throwIfAborted();
    if (current.retired || !session.browser.isConnected()) throw needsSignIn();
    if (!(await loginCookiePresent(session.context, provider))) {
      invalidate();
      throw needsSignIn();
    }
    return { ...session, release, invalidate };
  } catch (error) {
    retire(key, current);
    await release();
    throw error;
  }
}

export async function withWebAccountPage<T>(
  provider: WebAccountProvider,
  _connectionId: string,
  credential: string,
  options: WebAccountLoginOptions,
  read: (page: Page) => Promise<T>
): Promise<T> {
  if (provider === "chatgpt-web-codex") {
    options = await withResolvedWebAccountProxy(provider, options);
  }
  return withSessionPage(provider, credential, { ...options, restoreOnly: true }, read);
}

async function withSessionPage<T>(
  provider: WebAccountProvider,
  credential: string,
  options: ProbeOptions,
  read: (page: Page) => Promise<T>
): Promise<T> {
  const session = await borrow(provider, credential, options);
  let page: Page | undefined;
  let verified = false;
  // A signed-in page whose read failed still holds a session worth saving for the retry.
  let signedIn = false;
  const abort = () => {
    void page?.close().catch(() => {});
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    page = await session.context.newPage();
    options.signal?.throwIfAborted();
    const result = await read(page);
    verified = true;
    return result;
  } catch (error) {
    if (options.signal?.aborted)
      throw new WebAccountLoginError("The sign-in was aborted.", "aborted");
    const authError =
      error instanceof WebAccountLoginError
        ? error
        : page && page.url() !== "about:blank"
          ? await assertWebAccountPageSignedIn(page, provider).then(
              () => {
                signedIn = true;
                return undefined;
              },
              (cause: unknown) => (cause instanceof WebAccountLoginError ? cause : undefined)
            )
          : undefined;
    if (authError?.reason === "picker_unavailable") signedIn = true;
    if (!authError) throw error;
    if (authError.reason === "expired") session.invalidate();
    throw authError;
  } finally {
    options.signal?.removeEventListener("abort", abort);
    await page?.close().catch(() => {});
    await session.release(verified || signedIn || options.restoreOnly === true);
  }
}
