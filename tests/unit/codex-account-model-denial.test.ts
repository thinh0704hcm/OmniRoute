import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("codex-account-model-denial");
const { buildRequest, handleChat, settingsDb } = harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const { clearAllModelLockouts, isModelLocked } =
  await import("../../open-sse/services/accountFallback.ts");
const { shouldSkipConnDisable } = await import("../../open-sse/services/combo/comboPredicates.ts");

const model = "gpt-6.1-sol";
const message = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
const rejection = {
  detail: message,
  error: { type: "invalid_request_error", code: "model_not_found", message },
};

test.beforeEach(async () => {
  await harness.resetStorage();
  clearAllModelLockouts();
  await settingsDb.updateSettings({ resilienceSettings: { quotaPreflight: { enabled: false } } });
});
test.after(async () => {
  await harness.cleanup();
});

async function accounts() {
  return Promise.all(
    [1, 2].map((priority) =>
      providersDb.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: `account-${priority}`,
        priority,
        accessToken: `fixture-access-${priority}`,
        isActive: true,
        testStatus: "active",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        providerSpecificData: { workspaceId: `fixture-workspace-${priority}` },
      })
    )
  );
}

for (const scenario of ["sibling succeeds", "all reject", "explicit pin"] as const) {
  test(`exact ChatGPT-account model denial: ${scenario}`, { timeout: 30_000 }, async () => {
    const connections = await accounts();
    await harness.combosDb.createCombo({
      name: "fleet-sol-medium-fixture",
      strategy: "priority",
      models: [`codex/${model}-medium`],
      config: { maxRetries: 0 },
    });
    const attempts: string[] = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      assert.match(request.url, /chatgpt\.com\/backend-api\/codex\/responses/);
      const account = request.headers.get("chatgpt-account-id")!;
      attempts.push(account);
      assert.ok(attempts.length <= 2, "an excluded account must never be tried again");
      if (scenario !== "sibling succeeds" || attempts.length === 1) {
        return Response.json(rejection, { status: 400 });
      }
      const response = {
        id: "fixture-response",
        object: "response",
        status: "completed",
        model,
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      return new Response(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
        { headers: { "content-type": "text/event-stream" } }
      );
    };
    const response = await handleChat(
      buildRequest({
        body: {
          model: scenario === "explicit pin" ? `codex/${model}` : "fleet-sol-medium-fixture",
          stream: false,
          messages: [{ role: "user", content: "pong" }],
        },
        headers: scenario === "explicit pin" ? { "x-omniroute-connection": connections[0].id } : {},
      })
    );
    const body = await response.json();
    if (scenario === "sibling succeeds") {
      assert.equal(response.status, 200);
      assert.match(JSON.stringify(body), /pong/);
      assert.equal(new Set(attempts).size, 2);
    } else {
      assert.ok(
        response.status >= 400 && response.status < 600,
        "must terminate with a clean error"
      );
      assert.ok(body.error);
      assert.equal(attempts.length, scenario === "explicit pin" ? 1 : 2);
      assert.equal(new Set(attempts).size, attempts.length);
    }
    const rejected = connections.find((c) => c.providerSpecificData.workspaceId === attempts[0])!;
    assert.equal(
      isModelLocked("codex", rejected.id, scenario === "explicit pin" ? model : `${model}-medium`),
      true
    );
    assert.equal(isModelLocked("codex", rejected.id, "gpt-5.5"), false);
    const row = await providersDb.getProviderConnectionById(rejected.id);
    assert.equal(row.isActive, true, "a missing model must not disable its account");
    assert.ok(!row.rateLimitedUntil, "no connection-wide cooldown");
  });
}

test("ordinary provider-wide unsupported, malformed input and safety refusals keep their handling", () => {
  for (const result of [
    { status: 400, error: "The requested model is not supported" },
    {
      status: 400,
      error: "Invalid request body",
      errorCode: "invalid_request",
      errorType: "invalid_request_error",
    },
    {
      status: 400,
      error: message,
      errorCode: "content_policy_violation",
      errorType: "invalid_request_error",
    },
    { status: 400, error: message, errorCode: "plugin_block" },
  ])
    assert.equal(shouldSkipConnDisable(result, false, false, "codex"), true);
  assert.equal(
    shouldSkipConnDisable(
      {
        status: 400,
        error: message,
        errorCode: "model_not_found",
        errorType: "invalid_request_error",
      },
      false,
      false,
      "openai"
    ),
    true
  );
});
