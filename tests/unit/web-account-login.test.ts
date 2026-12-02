import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Browser } from "playwright-core";

import "../_setup/isolateDataDir.ts";
import { ChatGptWebCodexExecutor } from "../../open-sse/executors/chatgpt-web-codex.ts";
import { stopChatGptWebCodexRuntime } from "../../open-sse/executors/chatgpt-web-codex/runtime.ts";
import { getGeminiWebTaskUsage } from "../../open-sse/services/usage/geminiWebTask.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  decodeWebAccountCredentials,
  isLegacySessWebAccountCredential,
  isWebAccountProvider,
  normalizeWebAccountCredential,
  WEB_ACCOUNT_MIGRATION_MESSAGE,
} from "../../open-sse/utils/webAccountCredentials.ts";
import {
  stopWebAccountSessions,
  WebAccountLoginError,
} from "../../open-sse/utils/webAccountLogin.ts";
import { webAccountTotp } from "../../open-sse/utils/webAccountTotp.ts";
import { ChatGptBrowserWorker } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";
import { decryptConnectionFields, encryptConnectionFields } from "../../src/lib/db/encryption.ts";
import { looksLikeMaskedApiKey, maskStoredApiKey } from "../../src/shared/utils/apiKeyMask.ts";

const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const sample = { account: "canary@example.com", password: "fixture only", totpSeed: seed };
const credential = `login:${JSON.stringify(sample)}`;

test("account login is scoped to Codex Web and Gemini Task", () => {
  assert.equal(isWebAccountProvider("chatgpt-web-codex"), true);
  assert.equal(isWebAccountProvider("gemini-web-task"), true);
  assert.equal(isWebAccountProvider("chatgpt-web"), false);
  assert.equal(isWebAccountProvider("gemini-web"), false);
  assert.equal(isLegacySessWebAccountCredential("gemini-web-task", "sess:gemini-fixture"), true);
  assert.equal(isLegacySessWebAccountCredential("chatgpt-web-codex", "sess:fixture"), true);
  assert.equal(isLegacySessWebAccountCredential("gemini-web", "sess:gemini-fixture"), false);
  assert.deepEqual(decodeWebAccountCredentials(credential), sample);
  const formattedSeed = seed.slice(0, 16).toLowerCase() + " " + seed.slice(16).toLowerCase();
  assert.equal(
    normalizeWebAccountCredential(
      `login:${JSON.stringify({ ...sample, totpSeed: formattedSeed })}`
    ),
    credential
  );
  for (const invalid of ["invalid", "login:invalid", 'login:{"account":"only"}']) {
    assert.throws(
      () => decodeWebAccountCredentials(invalid),
      /email account, password, and Base32/
    );
  }
  assert.throws(
    () => decodeWebAccountCredentials(`login:${JSON.stringify({ ...sample, cookie: "legacy" })}`),
    /Base32/
  );
});

test("Gemini Task quota rejects retired Sess credentials before opening a browser", async () => {
  assert.deepEqual(await getGeminiWebTaskUsage({ apiKey: "sess:old-gemini" }), {
    message: WEB_ACCOUNT_MIGRATION_MESSAGE,
  });
});

test("TOTP matches RFC 6238 SHA-1 vectors truncated to six digits", () => {
  assert.equal(webAccountTotp(seed, 59_000), "287082");
  assert.equal(webAccountTotp(seed, 1_111_111_109_000), "081804");
  assert.equal(webAccountTotp(seed, 1_234_567_890_000), "005924");
});

test("account credentials require encryption and are masked without revealing any fragment", (t) => {
  const saved = process.env.STORAGE_ENCRYPTION_KEY;
  t.after(() => {
    if (saved === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
    else process.env.STORAGE_ENCRYPTION_KEY = saved;
  });
  delete process.env.STORAGE_ENCRYPTION_KEY;
  assert.throws(
    () => encryptConnectionFields({ apiKey: credential }),
    /requires STORAGE_ENCRYPTION_KEY/
  );
  assert.equal(encryptConnectionFields({ apiKey: "legacy" }).apiKey, "legacy");

  process.env.STORAGE_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const row = encryptConnectionFields({ apiKey: credential });
  assert.match(row.apiKey, /^enc:v1:/);
  assert.doesNotMatch(row.apiKey, /canary@example.com|fixture only|GEZDGNBV/);
  assert.equal(decryptConnectionFields(row).apiKey, credential);
  assert.equal(maskStoredApiKey(credential), "****");
  assert.equal(looksLikeMaskedApiKey(maskStoredApiKey(credential)), true);
});

test("Codex Web renews a managed login before Send and never retries an activated Send", async (t) => {
  const { chromium } = await loadPatchright();
  const oldDisplay = process.env.DISPLAY;
  process.env.DISPLAY = ":fixture";
  const closed: number[] = [];
  let created = 0;
  const launch = t.mock.method(chromium, "launch", async () => {
    const number = ++created;
    const events = new EventEmitter();
    let connected = true;
    const context = {
      cookies: async () => [{ name: "__Secure-next-auth.session-token", value: "fixture" }],
      newPage: async () => {
        const composer = { filter: () => composer, first: () => composer, count: async () => 1 };
        return {
          context: () => context,
          goto: async () => {},
          url: () => "https://chatgpt.com/",
          locator: () => composer,
          close: async () => {},
        };
      },
    };
    return {
      newContext: async () => context,
      isConnected: () => connected,
      once: events.once.bind(events),
      close: async () => {
        if (!connected) return;
        connected = false;
        closed.push(number);
        events.emit("disconnected");
      },
    } as unknown as Browser;
  });
  t.after(async () => {
    if (oldDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = oldDisplay;
    await stopWebAccountSessions();
    await stopChatGptWebCodexRuntime();
  });

  let calls = 0;
  t.mock.method(ChatGptBrowserWorker.prototype, "run", async (turn) => {
    calls++;
    if (calls === 1) throw new WebAccountLoginError("fixture session expired before Send");
    if (calls === 3) {
      await turn.onSendActivated?.();
      throw new WebAccountLoginError("fixture session lost after Send");
    }
    turn.onTextDelta("managed account ready");
    return "managed account ready";
  });
  const executor = new ChatGptWebCodexExecutor();
  const run = async (turnId: string, apiKey = credential) => {
    const result = await executor.execute({
      model: "luna",
      body: {
        _nativeCodexPassthrough: true,
        model: "gpt-5.6-luna",
        input: [{ role: "user", content: "Say ready." }],
        client_metadata: {
          "x-codex-turn-metadata": JSON.stringify({ thread_id: "fixture-thread", turn_id: turnId }),
        },
      },
      clientHeaders: { originator: "codex_cli_rs" },
      clientResponseFormat: FORMATS.OPENAI_RESPONSES,
      credentials: {
        connectionId: "fixture-codex-account",
        apiKey,
        providerSpecificData: {
          codexWebModels: [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", efforts: ["low"] }],
        },
      },
      stream: false,
    });
    return result instanceof Response ? result : result.response;
  };

  const legacy = await run("legacy", "sess:fixture");
  assert.equal(legacy.status, 401);
  assert.match((await legacy.json()).error.message, /OmniRoute-managed sign-in/);
  assert.equal(launch.mock.callCount(), 0);

  const renewed = await run("renewed");
  assert.equal(renewed.status, 200);
  const completed = await renewed.json();
  assert.equal(completed.status, "completed");
  assert.match(JSON.stringify(completed.output), /managed account ready/);
  assert.equal(launch.mock.callCount(), 2);
  assert.deepEqual(closed, [1]);

  const submitted = await run("submitted");
  assert.equal((await submitted.json()).status, "failed");
  assert.equal(calls, 3);
  assert.equal(launch.mock.callCount(), 2);
});
