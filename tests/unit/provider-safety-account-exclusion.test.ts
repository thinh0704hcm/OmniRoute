import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("provider-safety-account-exclusion");
const { buildRequest, handleChat, settingsDb } = harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const { setFeatureFlagOverride } = await import("../../src/lib/db/featureFlags.ts");
const { clearAllModelLockouts, isModelLocked } =
  await import("../../open-sse/services/accountFallback.ts");
const model = "gpt-5.5";
const message =
  "This request was blocked by our safety systems. Reason: Potentially unintended activity.";

test.beforeEach(async () => {
  await harness.resetStorage();
  harness.BaseExecutor.RETRY_CONFIG.delayMs = harness.originalRetryDelayMs;
  clearAllModelLockouts();
  setFeatureFlagOverride("PROVIDER_SAFETY_STOPS_TERMINAL", "false");
  await settingsDb.updateSettings({ resilienceSettings: { quotaPreflight: { enabled: false } } });
});
test.after(() => harness.cleanup());

test(
  "a later 429 cannot rotate internally back to an already-refused account",
  { timeout: 30_000 },
  async () => {
    await accounts();
    harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
    const attempts: string[] = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      assert.match(request.url, /chatgpt\.com\/backend-api\/codex\/responses/);
      const account = request.headers.get("chatgpt-account-id")!;
      attempts.push(account);
      if (attempts.length === 1 || account === attempts[0]) {
        return Response.json(
          { error: { code: "misalignment_policy_violation", message: "Policy rejection" } },
          { status: 403 }
        );
      }
      return Response.json(
        { error: { code: "rate_limit_exceeded", message: "Rate limit reached" } },
        { status: 429, headers: { "retry-after": "1" } }
      );
    };
    const response = await handleChat(
      buildRequest({
        body: {
          model: `codex/${model}`,
          stream: false,
          messages: [{ role: "user", content: "pong" }],
        },
      })
    );
    await response.text();
    assert.equal(new Set(attempts).size, 2);
    assert.equal(attempts.filter((account) => account === attempts[0]).length, 1);
  }
);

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

function success() {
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
}

for (const fixture of [
  {
    name: "named",
    status: 403,
    code: "misalignment_policy_violation",
    message: "Policy rejection",
  },
  { name: "legacy", status: 403, code: "bad_request", message },
  {
    name: "content policy",
    status: 400,
    code: "content_policy_violation",
    message: "Policy rejection",
  },
] as const) {
  for (const scenario of [
    "sibling succeeds",
    "streaming sibling succeeds",
    "combo sibling succeeds",
    "all refuse",
    "header pin",
    "combo pin",
    "terminal flag",
  ] as const) {
    test(`${fixture.name}: ${scenario}`, { timeout: 30_000 }, async () => {
      const connections = await accounts();
      const pinned = scenario === "header pin" || scenario === "combo pin";
      const siblingSucceeds = scenario.endsWith("sibling succeeds");
      const stream = scenario === "streaming sibling succeeds";
      const combo =
        scenario.startsWith("combo") || scenario === "all refuse" || scenario === "terminal flag";
      if (scenario === "terminal flag")
        setFeatureFlagOverride("PROVIDER_SAFETY_STOPS_TERMINAL", "true");
      if (combo) {
        await harness.combosDb.createCombo({
          name: "safety-fixture",
          strategy: "priority",
          models:
            scenario === "combo pin"
              ? [{ model: `codex/${model}`, connectionId: connections[0].id }]
              : [`codex/${model}`],
          config: { maxRetries: 4, retryDelayMs: 0, maxSetRetries: 0 },
        });
      }
      const attempts: string[] = [];
      globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        assert.match(request.url, /chatgpt\.com\/backend-api\/codex\/responses/);
        attempts.push(request.headers.get("chatgpt-account-id")!);
        assert.ok(attempts.length <= 2, "refused accounts must not be sent the request again");
        if (siblingSucceeds && attempts.length === 2) return success();
        return Response.json(
          {
            error: { message: fixture.message, type: "invalid_request_error", code: fixture.code },
          },
          { status: fixture.status }
        );
      };
      const response = await handleChat(
        buildRequest({
          body: {
            model: combo ? "safety-fixture" : `codex/${model}`,
            stream,
            messages: [{ role: "user", content: "pong" }],
          },
          headers: scenario === "header pin" ? { "x-omniroute-connection": connections[0].id } : {},
        })
      );
      const body = stream && response.ok ? await response.text() : await response.json();
      if (siblingSucceeds) assert.equal(response.status, 200);
      else if (combo) assert.ok(response.status >= 400 && response.status < 600);
      else assert.equal(response.status, fixture.status);
      assert.equal(attempts.length, pinned || scenario === "terminal flag" ? 1 : 2);
      assert.equal(new Set(attempts).size, attempts.length);
      if (pinned) assert.equal(attempts[0], connections[0].providerSpecificData.workspaceId);
      if (siblingSucceeds) assert.match(JSON.stringify(body), /pong/);
      else assert.ok(body.error);
      for (const connection of connections) {
        const row = await providersDb.getProviderConnectionById(connection.id);
        assert.equal(row.isActive, true, "a safety refusal must not disable its account");
        assert.equal(row.testStatus, "active");
        assert.ok(!row.rateLimitedUntil, "no connection cooldown");
        assert.equal(isModelLocked("codex", connection.id, model), false, "no model lockout");
      }
      // A fresh client request must still be able to select the refused account.
      attempts.length = 0;
      globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        attempts.push(request.headers.get("chatgpt-account-id")!);
        return success();
      };
      const next = await handleChat(
        buildRequest({
          body: {
            model: `codex/${model}`,
            stream: false,
            messages: [{ role: "user", content: "next" }],
          },
          headers: { "x-omniroute-connection": connections[0].id },
        })
      );
      await next.text();
      assert.equal(next.status, 200);
      assert.deepEqual(attempts, [connections[0].providerSpecificData.workspaceId]);
    });
  }
}

test(
  "refused accounts appear as safety-excluded in the next target's no-sibling diagnostic",
  { timeout: 30_000 },
  async () => {
    const connections = await accounts();
    await harness.combosDb.createCombo({
      name: "safety-diagnostic-fixture",
      strategy: "priority",
      models: [`codex/${model}`, "codex/gpt-5.3-codex"],
      config: { maxRetries: 0, maxSetRetries: 0 },
    });
    const attempts: string[] = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      assert.match(request.url, /chatgpt\.com\/backend-api\/codex\/responses/);
      attempts.push(request.headers.get("chatgpt-account-id")!);
      assert.ok(attempts.length <= 2, "the next model must not reuse either refused account");
      return Response.json(
        {
          error: {
            code: "content_policy_violation",
            type: "invalid_request_error",
            message: "Policy rejection",
          },
        },
        { status: 400 }
      );
    };
    const response = await handleChat(
      buildRequest({
        body: {
          model: "safety-diagnostic-fixture",
          stream: false,
          messages: [{ role: "user", content: "pong" }],
        },
      })
    );
    const body = await response.json();
    assert.ok(response.status >= 400 && response.status < 600);
    assert.equal(attempts.length, 2);
    assert.equal(new Set(attempts).size, 2);
    assert.match(JSON.stringify(body), /safety-excluded/);
    for (const connection of connections) {
      assert.ok(JSON.stringify(body).includes(connection.id.slice(0, 8)));
      assert.ok(!JSON.stringify(body).includes(connection.accessToken));
    }
  }
);

for (const fixture of [
  { code: "invalid_request", type: "invalid_request_error", message: "Invalid request body" },
  { code: "context_length_exceeded", type: "invalid_request_error", message: "Context too long" },
  {
    code: "model_not_found",
    type: "invalid_request_error",
    message: "The requested model is not supported",
  },
  { code: "plugin_block", type: "plugin_block", message: "Blocked by a local plugin" },
  { code: "bad_request", type: "invalid_request_error", message: `Quoted example: ${message}` },
]) {
  test(
    `guard: ${fixture.code}/${fixture.message} does not gain sibling retries`,
    { timeout: 30_000 },
    async () => {
      await accounts();
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts += 1;
        return Response.json({ error: fixture }, { status: 400 });
      };
      const response = await handleChat(
        buildRequest({
          body: {
            model: `codex/${model}`,
            stream: false,
            messages: [{ role: "user", content: "pong" }],
          },
        })
      );
      await response.text();
      assert.equal(response.status, 400);
      assert.equal(attempts, 1);
    }
  );
}
