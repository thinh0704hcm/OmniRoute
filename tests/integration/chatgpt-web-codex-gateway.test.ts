import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import type { CodexWebPickerModel } from "../../open-sse/vendor/codex-chatgpt-web/codex-picker.ts";
import { serveRetentionRoutes as serveRoutes } from "./_videoRetentionHttp.ts";

const origin = "https://chatgpt.com";
const conversationPath = "/local/01234567-1234-1234-1234-0123456789ab";
const model: CodexWebPickerModel = {
  id: "gpt-6.2-sol",
  name: "GPT-6.2 Sol",
  efforts: ["low", "medium"],
};
const tool = {
  type: "function",
  name: "fixture_number",
  parameters: { type: "object", properties: {} },
};

type OutputItem = {
  type: string;
  name?: string;
  call_id?: string;
  content?: { text?: string }[];
};
type ResponseEvent = {
  type: string;
  response?: { output: OutputItem[]; error?: { code?: string } };
  error?: { code?: string };
};

function readEvents(body: string): ResponseEvent[] {
  return body.split(/\r?\n\r?\n/).flatMap((frame) => {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    return data && data !== "[DONE]" ? [JSON.parse(data) as ResponseEvent] : [];
  });
}

test(
  "Codex Web uses Patchright to complete native Responses through gateway HTTP",
  { timeout: 120_000 },
  async (t) => {
    const { chromium } = await loadPatchright();
    const executablePath = [chromium.executablePath(), "/usr/bin/chromium"].find(existsSync);
    if (!executablePath) {
      if (process.env.REQUIRE_CODEX_WEB_FIXTURE_BROWSER === "1") {
        assert.fail("Install Patchright Chromium before running the Codex Web gateway profile.");
      }
      return t.skip("Patchright Chromium is unavailable");
    }

    const dataDir = await mkdtemp(join(tmpdir(), "omniroute-codex-web-http-"));
    const previousEnv = process.env;
    process.env = {
      ...previousEnv,
      DATA_DIR: dataDir,
      OMNIROUTE_PLUGINS_DIR: join(dataDir, "plugins"),
      CODEX_CHATGPT_WEB_HOME: join(dataDir, "codex-web"),
      CHATGPT_WEB_CODEX_USE_CDP_PROFILE: "0",
      API_KEY_SECRET: "codex-web-gateway-test-api-key",
      REQUIRE_API_KEY: "true",
      DISABLE_SQLITE_AUTO_BACKUP: "true",
      APP_LOG_TO_FILE: "false",
    };
    const savedDispatcher = getGlobalDispatcher();
    const network = new MockAgent();
    network.disableNetConnect();
    setGlobalDispatcher(network);
    let closeGateway: (() => Promise<void>) | undefined;
    let closeRuntime: (() => Promise<void>) | undefined;
    let closeBrowser: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await closeGateway?.();
        await closeRuntime?.();
      } finally {
        await closeBrowser?.();
        setGlobalDispatcher(savedDispatcher);
        await network.close();
        process.env = previousEnv;
        await rm(dataDir, { recursive: true, force: true });
      }
    });
    const browser = await chromium.launch({ executablePath, headless: true });
    closeBrowser = browser.close.bind(browser);
    // Closing a production CDP client disconnects it without killing the remote browser.
    t.mock.method(browser, "close", async () => {});
    const context = await browser.newContext({ serviceWorkers: "block" });
    const browserCookies = [
      {
        name: "__Secure-next-auth.session-token",
        value: "synthetic-browser-fixture",
        domain: "chatgpt.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
    ];
    await context.addCookies(browserCookies);
    // Patchright evaluates some callbacks in an isolated world. Install tsx's naming
    // helper there on each navigation, where a normal page init script cannot reach it.
    async function prepareEvaluationWorld(page: Page) {
      await page.evaluate(() => {
        Reflect.set(globalThis, "__name", (value: unknown) => value);
      });
      await page.locator("html").evaluate(() => {
        Reflect.set(globalThis, "__name", (value: unknown) => value);
      });
    }
    const newPage = context.newPage.bind(context);
    t.mock.method(context, "newPage", async () => {
      const page = await newPage();
      await prepareEvaluationWorld(page);
      const goto = page.goto.bind(page);
      t.mock.method(page, "goto", async (...args: Parameters<Page["goto"]>) => {
        const response = await goto(...args);
        await prepareEvaluationWorld(page);
        return response;
      });
      return page;
    });
    const sends: { path: string; prompt: string; effort: string }[] = [];
    const visits: string[] = [];
    await context.exposeBinding("recordFixtureSend", (_source, value: (typeof sends)[number]) => {
      sends.push(value);
    });
    const html = await readFile(
      new URL("./fixtures/chatgpt-web-codex.html", import.meta.url),
      "utf8"
    );
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin && (url.pathname === "/" || url.pathname === conversationPath)) {
        visits.push(url.pathname);
        await route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
      } else {
        await route.abort("blockedbyclient");
      }
    });
    t.mock.method(chromium, "connectOverCDP", async (endpoint: string) => {
      assert.equal(endpoint, "http://127.0.0.1:9222");
      return browser;
    });

    const { POST } = await import("../../src/app/api/v1/responses/route.ts");
    const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
    const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
    const { closeDbInstance } = await import("../../src/lib/db/core.ts");
    const { closeCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
    const { encodeChatGptWebCodexSecrets } =
      await import("../../open-sse/executors/chatgpt-web-codex/credentials.ts");
    const { ensureConnectionStorageStateFromCredential } =
      await import("../../open-sse/executors/chatgpt-web-codex/storageState.ts");
    const { writeVerificationMarker } =
      await import("../../open-sse/vendor/codex-chatgpt-web/browser-login.ts");
    const { stopChatGptWebCodexRuntime } =
      await import("../../open-sse/executors/chatgpt-web-codex/runtime.ts");

    const gateway = await serveRoutes({ "/v1/responses": POST });
    network.enableNetConnect(new URL(gateway.url).host);
    closeGateway = gateway.close;
    closeRuntime = async () => {
      await stopChatGptWebCodexRuntime();
      await closeCallLogSaves(10_000);
      closeDbInstance({ checkpointMode: null });
    };
    const secrets = { storageState: { cookies: browserCookies, origins: [] } };
    const provider = await createProviderConnection({
      provider: "chatgpt-web-codex",
      authType: "apikey",
      name: "local Codex browser fixture",
      apiKey: encodeChatGptWebCodexSecrets(secrets),
      isActive: true,
      testStatus: "active",
      providerSpecificData: {
        browserCdpEndpoint: "http://127.0.0.1:9222",
        browserVerified: true,
        codexWebModels: [model],
      },
    });
    writeVerificationMarker(ensureConnectionStorageStateFromCredential(provider.id, secrets), {
      solAvailable: true,
      proAvailable: false,
      codexWebModels: [model],
    });
    const apiKey = await createApiKey("codex-gateway-fixture", "fixture-machine");

    async function responses(
      threadId: string,
      input: object[],
      tools: object[] = [],
      effort: "low" | "medium" = "low"
    ) {
      const modelId = effort === "medium" ? `${model.id}-medium` : model.id;
      const response = await fetch(gateway.url + "/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          "content-type": "application/json",
          originator: "codex_cli_rs",
        },
        body: JSON.stringify({
          model: `chatgpt-web-codex/${modelId}`,
          reasoning: { effort },
          stream: true,
          store: false,
          client_metadata: {
            "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: randomUUID() }),
          },
          input,
          tools,
        }),
        signal: AbortSignal.timeout(45_000),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      return readEvents(body);
    }

    const short = await responses(randomUUID(), [
      { role: "user", content: "Reply exactly Fixture ready." },
    ]);
    const shortTerminal = short.at(-1);
    assert.equal(shortTerminal?.type, "response.completed");
    assert.equal(shortTerminal.response?.output.at(-1)?.content?.at(-1)?.text, "Fixture ready");

    const threadId = randomUUID();
    const user = {
      role: "user",
      content: "FIXTURE_USE_TOOL. Call fixture_number, then echo the result.",
    };
    const first = await responses(threadId, [user], [tool]);
    const firstTerminal = first.at(-1);
    assert.equal(firstTerminal?.type, "response.completed");
    const call = firstTerminal.response?.output.find((item) => item.type === "function_call");
    assert.equal(call?.name, tool.name);
    assert.ok(call.call_id);

    const resumed = await responses(
      threadId,
      [user, call, { type: "function_call_output", call_id: call.call_id, output: "7341" }],
      [tool]
    );
    assert.deepEqual(
      visits.filter((path) => path !== "/"),
      [conversationPath]
    );
    assert.deepEqual(
      sends.map(({ path }) => path),
      ["/", "/", conversationPath]
    );
    const resumedTerminal = resumed.at(-1);
    assert.equal(resumedTerminal?.type, "response.completed");
    assert.equal(resumedTerminal.response?.output.at(-1)?.content?.at(-1)?.text, "7341");
    assert.match(sends[2].prompt, /7341/);
    assert.doesNotMatch(sends[2].prompt, /FIXTURE_USE_TOOL/);

    const ordinaryThread = randomUUID();
    const firstQuestion = { role: "user", content: "FIXTURE_FIRST_QUESTION" };
    const firstAnswer = (await responses(ordinaryThread, [firstQuestion], [], "medium")).at(-1);
    assert.equal(firstAnswer?.type, "response.completed");
    const assistantMessage = firstAnswer.response?.output.find((item) => item.type === "message");
    assert.ok(assistantMessage);
    const nextQuestion = { role: "user", content: "FIXTURE_NEXT_QUESTION" };
    const history = [firstQuestion, assistantMessage, nextQuestion];

    const nextAnswer = (await responses(ordinaryThread, history, [], "medium")).at(-1);
    assert.equal(nextAnswer?.type, "response.completed");
    assert.equal(sends[3].effort, "Medium");
    assert.equal(sends[4].effort, "Medium");
    assert.equal(sends[4].path, conversationPath);
    assert.match(sends[4].prompt, /FIXTURE_NEXT_QUESTION/);
    assert.doesNotMatch(sends[4].prompt, /FIXTURE_FIRST_QUESTION|Fixture ready/);

    const separateAnswer = (await responses(randomUUID(), history, [], "medium")).at(-1);
    assert.equal(separateAnswer?.type, "response.completed");
    assert.equal(sends[5].path, "/");
    assert.match(sends[5].prompt, /FIXTURE_FIRST_QUESTION/);

    const failed = await responses(randomUUID(), [
      { role: "user", content: "FIXTURE_NO_ACCEPTANCE" },
    ]);
    const failedTerminal = failed.at(-1);
    assert.equal(failedTerminal?.type, "response.failed");
    assert.equal(
      failedTerminal.response?.error?.code ?? failedTerminal.error?.code,
      "chatgpt_submission_ambiguous"
    );
    assert.equal(sends.length, 7);
    assert.equal(sends.filter(({ prompt }) => prompt.includes("FIXTURE_NO_ACCEPTANCE")).length, 1);
  }
);
