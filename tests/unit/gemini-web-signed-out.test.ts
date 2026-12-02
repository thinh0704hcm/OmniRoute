import test from "node:test";
import assert from "node:assert/strict";

const playwright = await import("playwright");
const patchright = await import("patchright");
const { GeminiWebExecutor } = await import("../../open-sse/executors/gemini-web.ts");
const originalLaunch = playwright.chromium.launch;
const originalPatchrightLaunch = patchright.chromium.launch;
test.afterEach(() => {
  playwright.chromium.launch = originalLaunch;
  patchright.chromium.launch = originalPatchrightLaunch;
});

async function run(signedOut: boolean, taskMode: boolean) {
  let typed = false;
  const segment = {
    filter: () => segment,
    and: () => segment,
    count: async () => 1,
    isVisible: async () => true,
    click: async () => {},
    waitFor: async () => {},
    first: () => segment,
  };
  const signIn = {
    filter: () => signIn,
    first: () => signIn,
    count: async () => Number(signedOut),
  };
  const chromium = taskMode ? patchright.chromium : playwright.chromium;
  chromium.launch = (async () => ({
    newContext: async () => ({
      addCookies: async () => {},
      newPage: async () => ({
        on: () => {},
        goto: async () => {},
        url: () => "https://gemini.google.com/app",
        waitForTimeout: async () => {},
        locator: (selector: string) =>
          selector.includes("accounts.google.com") ? signIn : segment,
        evaluate: async () => signedOut,
        waitForSelector: async () => ({ click: async () => {}, textContent: async () => "Auto" }),
        keyboard: {
          insertText: async () => {
            typed = true;
          },
          press: async () => {},
        },
      }),
    }),
    close: async () => {},
  })) as unknown as typeof chromium.launch;
  const result = await new GeminiWebExecutor({ taskMode }).execute({
    model: "gemini-4-neon",
    body: { messages: [{ role: "user", content: "hello" }], stream: false },
    stream: false,
    credentials: { apiKey: "__Secure-1PSID=fake" },
    signal: AbortSignal.timeout(20000),
    log: null,
  });
  const body = (await result.response.json()) as { error: { code: string; message: string } };
  return {
    status: result.response.status,
    code: body.error.code,
    message: body.error.message,
    typed,
  };
}

test("a signed-out session is an auth failure, so another account can be tried", async () => {
  for (const taskMode of [false, true]) {
    const { status, code, message, typed } = await run(true, taskMode);
    assert.deepEqual({ status, typed }, { status: 401, typed: false });
    if (taskMode) {
      assert.equal(code, "web_account_login_required");
      assert.match(message, /account session expired/);
    } else {
      assert.match(message, /signed out/);
    }
  }
});

test("a signed-in page that cannot switch models still fails closed with 400", async () => {
  const { status, code, typed } = await run(false, false);
  assert.deepEqual(
    { status, code, typed },
    { status: 400, code: "unsupported_control_for_provider", typed: false }
  );
});
