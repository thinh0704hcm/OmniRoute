import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ChatGptWebCodexExecutor } from "../../open-sse/executors/chatgpt-web-codex.ts";
import { encodeChatGptWebCodexSecrets } from "../../open-sse/executors/chatgpt-web-codex/credentials.ts";
import { requireChatGptWebCodexRoute } from "../../open-sse/executors/chatgpt-web-codex/models.ts";
import { ensureConnectionStorageStateFromCredential } from "../../open-sse/executors/chatgpt-web-codex/storageState.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { ChatGptWebAdapterError } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/adapter-error.ts";
import { writeVerificationMarker } from "../../open-sse/vendor/codex-chatgpt-web/browser-login.ts";
import {
  assertChatGptWebInputWithinLimits,
  assertChatGptWebMultipartInputWithinLimits,
  ChatGptBrowserWorker,
  closeChatGptBrowserWorkers,
  type BrowserTurn,
} from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/browser-worker.ts";

// Conservative transport policy from upstream v6.1.7, commit f9ad4ae83a579287105ad822dd0c3e0029b04ef6.
// These literals describe the preflight contract, not a new measurement of the remote service.
const LIMIT_ERROR = {
  name: "ChatGptWebAdapterError",
  status: 400,
  errorType: "invalid_request_error",
  code: "context_length_exceeded",
  retryable: false,
};

function preflight(
  id: string,
  proAvailable: boolean,
  chars: number,
  inputTokens = 1_000,
  messageTokens = 1_000
) {
  const route = requireChatGptWebCodexRoute(id);
  assertChatGptWebInputWithinLimits(
    inputTokens,
    messageTokens,
    route.backendModel,
    route.effort,
    { localToolsEnabled: true, solAvailable: route.sol, proAvailable },
    chars
  );
}

for (const [id, proAvailable] of [
  ["medium", false],
  ["high", false],
  ["medium", true],
  ["high", true],
  ["extra-high", true],
] as const) {
  test(`${id} on ${proAvailable ? "Pro" : "Plus"} accepts 500k chars and rejects the next char`, () => {
    const model = `chatgpt-web-codex/${id}`;
    assert.doesNotThrow(() => preflight(model, proAvailable, 500_000));
    assert.throws(() => preflight(model, proAvailable, 500_001), LIMIT_ERROR);
  });
}

for (const [id, proAvailable, limit] of [
  ["instant", false, 211_256],
  ["instant", true, 545_000],
  ["pro", true, 1_635_000],
] as const) {
  test(`${id} on ${proAvailable ? "Pro" : "Plus"} retains its distinct character boundary`, () => {
    assert.doesNotThrow(() => preflight(id, proAvailable, limit));
    assert.throws(() => preflight(id, proAvailable, limit + 1), LIMIT_ERROR);
  });
}

for (const id of ["luna", "think"]) {
  test(`${id} retains its token limit without acquiring a reasoning character limit`, () => {
    assert.doesNotThrow(() => preflight(id, false, 500_001, 28_000));
    assert.throws(() => preflight(id, false, 1, 28_001), LIMIT_ERROR);
  });
}

test("the character ceiling does not replace Plus context-token rejection", () => {
  assert.doesNotThrow(() => preflight("medium", false, 1, 89_999));
  assert.throws(() => preflight("medium", false, 1, 90_000), LIMIT_ERROR);
});

test("the character ceiling does not replace Pro message-token rejection", () => {
  assert.doesNotThrow(() => preflight("high", true, 1, 104_000, 103_000));
  assert.throws(() => preflight("high", true, 1, 104_000, 103_001), LIMIT_ERROR);
});

test("unknown backend models remain rejected before transport", () => {
  assert.throws(
    () =>
      assertChatGptWebInputWithinLimits(
        1_000,
        1_000,
        "unknown-model",
        "medium",
        { localToolsEnabled: true, solAvailable: true, proAvailable: false },
        1
      ),
    /context limit is not defined for model: unknown-model/
  );
});

for (const proAvailable of [false, true]) {
  for (const oversizedPart of ["stage", "final"] as const) {
    test(`multipart ${oversizedPart} on ${proAvailable ? "Pro" : "Plus"} respects the 500k boundary`, () => {
      const route = requireChatGptWebCodexRoute("high");
      const checkMultipart = (chars: number) =>
        assertChatGptWebMultipartInputWithinLimits(
          1_000,
          1_000,
          route.backendModel,
          route.effort,
          { localToolsEnabled: true, solAvailable: true, proAvailable },
          chars,
          2,
          {
            stagingEffort: "medium",
            maxStageMessageTokens: 1_000,
            maxStageChars: oversizedPart === "stage" ? chars : 1,
            finalMessageTokens: 1_000,
            finalMessageChars: oversizedPart === "final" ? chars : 1,
          }
        );
      assert.doesNotThrow(() => checkMultipart(500_000));
      assert.throws(() => checkMultipart(500_001), LIMIT_ERROR);
    });
  }
}

test("ChatGptWebCodexExecutor preserves resolved reasoning effort and proAvailable capability instead of clamping to low", async (t) => {
  const previousDataDir = process.env.DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), "omniroute-codex-effort-"));
  process.env.DATA_DIR = root;
  t.after(async () => {
    await closeChatGptBrowserWorkers();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  const captured: BrowserTurn[] = [];
  t.mock.method(ChatGptBrowserWorker.prototype, "run", async (turn: BrowserTurn) => {
    captured.push(turn);
    turn.onTextDelta("ok");
    return "ok";
  });

  const storageState = {
    cookies: [
      {
        name: "__Secure-next-auth.session-token",
        value: "fixture-effort",
        domain: ".chatgpt.com",
        path: "/",
        expires: -1,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ],
    origins: [],
  };
  const catalog = [
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["low", "medium", "high", "xhigh"] },
  ];
  const executor = new ChatGptWebCodexExecutor();

  const cases = [
    { connId: "conn-plus-high", proAvailable: false, effort: "high", expectedReasoning: "high" },
    { connId: "conn-plus-xhigh", proAvailable: false, effort: "xhigh", expectedReasoning: "high" },
    { connId: "conn-pro-xhigh", proAvailable: true, effort: "xhigh", expectedReasoning: "xhigh" },
  ] as const;

  for (const item of cases) {
    const statePath = ensureConnectionStorageStateFromCredential(item.connId, { storageState });
    writeVerificationMarker(statePath, { solAvailable: true, proAvailable: item.proAvailable });
    const res = await executor.execute({
      model: "gpt-6.2-sol",
      body: {
        _nativeCodexPassthrough: true,
        model: "gpt-6.2-sol",
        reasoning: { effort: item.effort },
        input: [{ role: "user", content: "hi" }],
        client_metadata: {
          "x-codex-turn-metadata": JSON.stringify({
            thread_id: `t-${item.connId}`,
            turn_id: "u-1",
          }),
        },
      },
      clientHeaders: { originator: "codex_cli_rs" },
      clientResponseFormat: FORMATS.OPENAI_RESPONSES,
      credentials: {
        connectionId: item.connId,
        apiKey: encodeChatGptWebCodexSecrets({ storageState }),
        providerSpecificData: {
          codexWebModels: catalog,
          proAvailable: item.proAvailable,
        },
      },
      stream: false,
    });
    const response = res instanceof Response ? res : res.response;
    assert.equal(response.status, 200);
  }

  assert.equal(captured.length, 3);
  assert.deepEqual(captured[0]?.codexPickerSelection, { modelId: "gpt-6.2-sol", effort: "high" });
  assert.equal(captured[0]?.reasoning, "high");
  assert.deepEqual(captured[1]?.codexPickerSelection, { modelId: "gpt-6.2-sol", effort: "xhigh" });
  assert.equal(captured[1]?.reasoning, "high");
  assert.deepEqual(captured[2]?.codexPickerSelection, { modelId: "gpt-6.2-sol", effort: "xhigh" });
  assert.equal(captured[2]?.reasoning, "xhigh");
  assert.equal(captured[2]?.capabilities.proAvailable, true);
});

test("ChatGptBrowserWorker skips legacy 211k preflight clamp in Codex Web mode while preserving non-Codex limits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omniroute-codex-300k-limit-"));
  const statePath = join(root, "storage-state.json");
  writeFileSync(statePath, '{"cookies":[],"origins":[]}\n');
  t.after(async () => {
    await closeChatGptBrowserWorkers();
    rmSync(root, { recursive: true, force: true });
  });

  const worker = ChatGptBrowserWorker.forProvider({
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    defaultModel: "gpt-5.6-sol",
    models: ["gpt-5.6-sol"],
    chatgptWeb: { storageStatePath: statePath, headed: false, localToolsEnabled: false },
  });
  t.mock.method(
    worker as unknown as { pageForNewTurn: () => Promise<never> },
    "pageForNewTurn",
    async () => {
      throw new Error("REACHED_BROWSER_PAGE");
    }
  );

  const makeTurn = (codexPickerSelection?: {
    modelId: string;
    effort?: "low" | "medium" | "high" | "xhigh";
  }): BrowserTurn => ({
    traceId: "trace-300k",
    modelId: "gpt-5.6-sol",
    reasoning: "low",
    capabilities: { localToolsEnabled: false, solAvailable: true, proAvailable: false },
    ...(codexPickerSelection ? { codexPickerSelection } : {}),
    prepare: async () => ({
      text: "x".repeat(300_000),
      images: [],
      files: [],
      release: () => {},
    }),
    onTextDelta: () => {},
  });

  await assert.rejects(
    () => worker.run(makeTurn({ modelId: "gpt-6.2-sol", effort: "high" })),
    /REACHED_BROWSER_PAGE/
  );

  await assert.rejects(() => worker.run(makeTurn(undefined)), LIMIT_ERROR);
});

test("ChatGptWebCodexExecutor returns HTTP 400 when adapter fails with status 400", async (t) => {
  const previousDataDir = process.env.DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), "omniroute-codex-400-"));
  process.env.DATA_DIR = root;
  t.after(async () => {
    await closeChatGptBrowserWorkers();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  t.mock.method(ChatGptBrowserWorker.prototype, "run", async () => {
    throw new ChatGptWebAdapterError("Prompt exceeded limit", {
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
  });

  const storageState = {
    cookies: [
      {
        name: "__Secure-next-auth.session-token",
        value: "fixture-400",
        domain: ".chatgpt.com",
        path: "/",
        expires: -1,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ],
    origins: [],
  };
  const statePath = ensureConnectionStorageStateFromCredential("conn-400", { storageState });
  writeVerificationMarker(statePath, { solAvailable: true, proAvailable: false });

  const executor = new ChatGptWebCodexExecutor();
  const res = await executor.execute({
    model: "gpt-6.2-sol",
    body: {
      _nativeCodexPassthrough: true,
      model: "gpt-6.2-sol",
      input: [{ role: "user", content: "hi" }],
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({ thread_id: "t-400", turn_id: "u-400" }),
      },
    },
    clientHeaders: { originator: "codex_cli_rs" },
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
    credentials: {
      connectionId: "conn-400",
      apiKey: encodeChatGptWebCodexSecrets({ storageState }),
      providerSpecificData: {
        codexWebModels: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["low", "high"] }],
      },
    },
    stream: false,
  });
  const response = res instanceof Response ? res : res.response;
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error?.code, "context_length_exceeded");
});
