/**
 * Gemini Web can answer StreamGenerate with a BardErrorInfo block or with a canned
 * "Something went wrong." reply instead of an answer. Both used to reach the client as
 * an empty-response 502 or as a successful answer whose text is the error. They now
 * return distinct 502 codes so combo fallback can move on.
 */
import test from "node:test";
import assert from "node:assert/strict";

const playwright = await import("playwright");
const { GeminiWebExecutor } = await import("../../open-sse/executors/gemini-web.ts");
const { parseGeminiStreamTurn } =
  await import("../../open-sse/executors/gemini-web/streamResponse.ts");

const STREAM_URL =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=x";

function answerFrame(text: string): string {
  const inner = new Array(80).fill(null);
  inner[4] = [[null, [text]]];
  return `[["wrb.fr", null, ${JSON.stringify(JSON.stringify(inner))}]]`;
}

const BARD_ERROR_FRAME = JSON.stringify([
  [
    "wrb.fr",
    null,
    null,
    null,
    null,
    [13, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1037]]]],
  ],
]);

function stubLaunch(streamBody: string) {
  let onResponse: ((resp: unknown) => Promise<void>) | null = null;
  const resp = { url: () => STREAM_URL, text: async () => streamBody };
  playwright.chromium.launch = (async () => ({
    newContext: async () => ({
      addCookies: async () => {},
      newPage: async () => ({
        on: (event: string, handler: (resp: unknown) => Promise<void>) => {
          if (event === "response") onResponse = handler;
        },
        goto: async () => {},
        waitForTimeout: async () => {},
        waitForSelector: async () => ({ click: async () => {} }),
        click: async () => {},
        // Upstream's mode menu (#21116): 3.1 Pro is already the checked option.
        evaluate: async (expression: unknown) => {
          const source = String(expression);
          if (/"sublabel":/.test(source)) {
            return { testId: "bard-mode-option-pro", checked: true, locked: false };
          }
          if (/mode-picker-sign-in-button/.test(source)) return false;
          return { queries: 0, responses: 0, busy: false, text: "" };
        },
        keyboard: {
          type: async () => {},
          insertText: async () => {},
          press: async () => {
            await onResponse?.(resp);
          },
        },
      }),
    }),
    close: async () => {},
  })) as unknown as typeof playwright.chromium.launch;
}

async function run(streamBody: string) {
  stubLaunch(streamBody);
  const result = await new GeminiWebExecutor().execute({
    model: "gemini-3.1-pro",
    body: { messages: [{ role: "user", content: "hello" }], stream: false },
    stream: false,
    credentials: { apiKey: "__Secure-1PSID=test-psid" },
    signal: AbortSignal.timeout(5000),
    log: null,
  });
  return { status: result.response.status, text: await result.response.text() };
}

const originalLaunch = playwright.chromium.launch;
test.afterEach(() => {
  playwright.chromium.launch = originalLaunch;
});

test("parseGeminiStreamTurn reports a BardErrorInfo block and its codes", () => {
  const turn = parseGeminiStreamTurn(`)]}'\n120\n${BARD_ERROR_FRAME}\n`);
  assert.equal(turn.text, "");
  assert.deepEqual(turn.bardErrorCodes, [13, 1037]);
});

test("parseGeminiStreamTurn flags a canned error reply but not an answer quoting one", () => {
  assert.equal(parseGeminiStreamTurn(answerFrame("Something went wrong.")).errorReply, true);
  assert.equal(
    parseGeminiStreamTurn(
      answerFrame("Sorry, something went wrong. Please try your request again.")
    ).errorReply,
    true
  );
  assert.equal(
    parseGeminiStreamTurn(answerFrame('The page said "Something went wrong." after login.'))
      .errorReply,
    false
  );
  // Gemini also uses this wording for genuine refusals; it stays an answer.
  assert.equal(
    parseGeminiStreamTurn(
      answerFrame(
        "I'm having a hard time fulfilling your request. Can I help you with something else instead?"
      )
    ).errorReply,
    false
  );
});

test("a BardErrorInfo StreamGenerate body becomes a distinct 502", async () => {
  const { status, text } = await run(`)]}'\n120\n${BARD_ERROR_FRAME}\n`);
  assert.equal(status, 502);
  const body = JSON.parse(text);
  assert.equal(body.error.code, "gemini_web_bard_error");
  assert.match(body.error.message, /BardErrorInfo code \[13, 1037\]/);
});

test("a canned 'Something went wrong.' reply is not returned as an answer", async () => {
  const { status, text } = await run(`)]}'\n10\n${answerFrame("Something went wrong.")}\n`);
  assert.equal(status, 502);
  assert.equal(JSON.parse(text).error.code, "gemini_web_error_reply");
});

test("a normal answer still succeeds", async () => {
  const { status, text } = await run(`)]}'\n10\n${answerFrame("Hello there.")}\n`);
  assert.equal(status, 200);
  assert.match(text, /Hello there\./);
});
