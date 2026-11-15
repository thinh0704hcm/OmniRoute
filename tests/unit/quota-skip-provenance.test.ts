import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("quota-skip-provenance");
const providers = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const { markQuotaPreflightAccountUnavailable } =
  await import("../../src/sse/services/quotaPreflightUnavailable.ts");
const { registerQuotaFetcher } = await import("../../open-sse/services/quotaPreflight.ts");
const { resolveQuotaExhaustionCutoffForTarget } =
  await import("../../open-sse/services/combo/quotaExhaustionCutoff.ts");
const { resolveResetWindowConfig } = await import("../../open-sse/services/combo/quotaScoring.ts");
const { quotaSkipRetryAfter } =
  await import("../../open-sse/services/combo/quotaSkipDiagnostics.ts");
const { clearAllModelLockouts, lockModel } =
  await import("../../open-sse/services/accountFallback.ts");
const quota = await import("../../src/domain/quotaCache.ts");
const model = "gpt-5.5";
const reset = () => new Date(Date.now() + 600_000).toISOString();

test.beforeEach(async () => {
  await harness.resetStorage();
  quota.__clearForTests();
  clearAllModelLockouts();
  registerQuotaFetcher("codex", async () => null);
  await harness.settingsDb.updateSettings({
    resilienceSettings: {
      quotaPreflight: { enabled: false },
      comboCooldownWait: { enabled: false },
    },
  });
  globalThis.fetch = async () => {
    throw new Error("offline quota test must never dispatch");
  };
});
test.after(() => harness.cleanup());

async function account(providerSpecificData: Record<string, unknown> = {}) {
  return providers.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "fixture",
    accessToken: "fixture-access",
    isActive: true,
    testStatus: "active",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    providerSpecificData,
  });
}

test("known preflight reset persists quota provenance and repeated round-robin skips remain 429", async () => {
  const connection = await account();
  await markQuotaPreflightAccountUnavailable(
    "codex",
    connection.id,
    { quotaPercent: 0.98, reason: "quota_exhausted", resetAt: reset() },
    model
  );
  const row = await providers.getProviderConnectionById(connection.id);
  assert.equal(row.providerSpecificData.codexScopeRateLimitSource.codex, "quota_preflight");
  await harness.combosDb.createCombo({
    name: "quota-repeat",
    strategy: "round-robin",
    models: [`codex/${model}`],
    config: { maxRetries: 0 },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await harness.handleChat(
      harness.buildRequest({
        body: {
          model: "quota-repeat",
          stream: false,
          messages: [{ role: "user", content: "pong" }],
        },
      })
    );
    const body = await response.json();
    assert.equal(response.status, 429, JSON.stringify(body));
    assert.match(JSON.stringify(body), /quota:/);
    assert.doesNotMatch(JSON.stringify(body), /100%/);
  }
});

for (const kind of ["cached policy", "quota lock", "quota row", "transport lock"] as const) {
  test(`${kind}: persisted cooldown diagnostics retain their cause`, async () => {
    const connection = await account({
      limitPolicy: { enabled: true, thresholdPercent: 97, windows: ["session"] },
    });
    if (kind === "quota lock" || kind === "transport lock") {
      lockModel(
        "codex",
        connection.id,
        model,
        kind === "quota lock" ? "quota_exhausted" : "server_error",
        600_000
      );
    } else {
      await providers.updateProviderConnection(connection.id, {
        rateLimitedUntil: reset(),
        lastErrorType: kind === "quota row" ? "quota_exhausted" : "server_error",
      });
    }
    if (kind === "cached policy")
      quota.setQuotaCache(connection.id, "codex", {
        session: {
          remainingPercentage: 2,
          resetAt: reset(),
          displayName: "Session",
          windowSeconds: 18000,
        },
      });
    const skipped: string[] = [];
    await auth.getProviderCredentials("codex", null, null, model, {
      onConnectionSkipped: (_id, reason) => skipped.push(reason),
    });
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].startsWith("quota:"), kind !== "transport lock", skipped[0]);
    if (kind === "cached policy") assert.match(skipped[0], /98%/);
  });
}

test("unknown paid-credit quota stays fail-closed without an exhausted diagnostic or percentage", async () => {
  const connection = await account({ allowPaidCredits: true });
  const skipped: string[] = [];
  const credentials = await auth.getProviderCredentialsWithQuotaPreflight(
    "codex",
    null,
    null,
    model,
    { onConnectionSkipped: (_id, reason) => skipped.push(reason) }
  );
  assert.deepEqual(
    skipped.filter((reason) => reason !== "request-excluded"),
    ["quota_unavailable"]
  );
  assert.ok(!credentials || !("allRateLimited" in credentials));
  const row = await providers.getProviderConnectionById(connection.id);
  assert.ok(!row.rateLimitedUntil);
  assert.ok(!row.providerSpecificData.codexScopeRateLimitedUntil);
  assert.equal(quotaSkipRetryAfter(skipped.map((reason) => ({ provider: "codex", reason }))), null);
});

test("unknown cutoff detail does not invent 100% exhaustion", async () => {
  const connection = await account({ allowPaidCredits: true });
  const decision = await resolveQuotaExhaustionCutoffForTarget(
    "codex",
    connection.id,
    { quotaPreflight: { enabled: true } } as Parameters<
      typeof resolveQuotaExhaustionCutoffForTarget
    >[2],
    resolveResetWindowConfig({}),
    "fixture",
    {},
    model
  );
  assert.equal(decision.blocked, true);
  assert.equal(decision.reason, "quota_unavailable");
  assert.doesNotMatch(decision.detail || "", /100%/);
});

test("cached cooldown uses earliest actual quota reset and leaves prefixing to the caller", async () => {
  const connection = await account({ limitPolicy: { enabled: false } });
  const sooner = new Date(Date.now() + 60_000).toISOString();
  await providers.updateProviderConnection(connection.id, { rateLimitedUntil: reset() });
  quota.setQuotaCache(connection.id, "codex", {
    session: { remainingPercentage: 0, resetAt: reset() },
    weekly: { remainingPercentage: 0, resetAt: sooner },
  });
  const skipped: { reason: string; resetAt?: string | null }[] = [];
  await auth.getProviderCredentials("codex", null, null, model, {
    onConnectionSkipped: (_id, reason, resetAt) => skipped.push({ reason, resetAt }),
  });
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /^quota:/);
  assert.doesNotMatch(skipped[0].reason, /conn:/);
  assert.equal(skipped[0].resetAt, sooner);
});

for (const pinned of [false, true]) {
  test(`unknown paid-credit quota keeps a non-quota 503 body (pin=${pinned})`, async () => {
    const connection = await account({ allowPaidCredits: true });
    await harness.settingsDb.updateSettings({
      resilienceSettings: {
        quotaPreflight: { enabled: true },
        comboCooldownWait: { enabled: false },
      },
    });
    await harness.combosDb.createCombo({
      name: "unknown-quota",
      strategy: "priority",
      models: pinned
        ? [{ model: `codex/${model}`, connectionId: connection.id }]
        : [`codex/${model}`],
      config: { maxRetries: 0 },
    });
    const response = await harness.handleChat(
      harness.buildRequest({
        body: {
          model: "unknown-quota",
          stream: false,
          messages: [{ role: "user", content: "pong" }],
        },
      })
    );
    const body = await response.json();
    assert.equal(response.status, 503, JSON.stringify(body));
    assert.match(JSON.stringify(body), /quota_unavailable/);
    assert.doesNotMatch(JSON.stringify(body), /100%|quota:/);
  });
}
