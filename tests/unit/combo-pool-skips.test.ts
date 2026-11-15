import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("combo-pool-skips");
const providers = await import("../../src/lib/db/providers.ts");
const { setQuotaCache, __clearForTests } = await import("../../src/domain/quotaCache.ts");
const { quotaSkipRetryAfter, formatQuotaSkipMessage } =
  await import("../../open-sse/services/combo/quotaSkipDiagnostics.ts");

test.beforeEach(async () => {
  await harness.resetStorage();
  __clearForTests();
  await harness.settingsDb.updateSettings({
    resilienceSettings: {
      quotaPreflight: { enabled: false },
      comboCooldownWait: { enabled: false },
    },
  });
});
test.after(() => harness.cleanup());

async function account(index: number, options: Record<string, unknown> = {}) {
  return providers.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: `fixture-${index}`,
    priority: index,
    accessToken: `fixture-access-${index}`,
    isActive: true,
    testStatus: "active",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    providerSpecificData: {
      workspaceId: `fixture-workspace-${index}`,
      limitPolicy: { enabled: true, thresholdPercent: 97, windows: ["session", "weekly"] },
    },
    ...options,
  });
}

async function request(strategy: string) {
  await harness.combosDb.createCombo({
    name: "skip-fixture",
    strategy,
    models: ["codex/gpt-6.1-sol-medium"],
    config: { maxRetries: 0 },
  });
  globalThis.fetch = async () => {
    throw new Error("a skipped pool must never dispatch");
  };
  return harness.handleChat(
    harness.buildRequest({
      body: { model: "skip-fixture", stream: false, messages: [{ role: "user", content: "pong" }] },
    })
  );
}

for (const strategy of ["priority", "round-robin"]) {
  test(`${strategy}: disabled-only pool retains 503 and identifies every account`, async () => {
    const connections = await Promise.all(
      Array.from({ length: 6 }, (_, index) => account(index, { isActive: false }))
    );
    const response = await request(strategy);
    const body = await response.json();
    assert.equal(response.status, 503);
    for (const connection of connections)
      assert.ok(body.error.message.includes(connection.id.slice(0, 8)));
    assert.match(body.error.message, /disabled/);
  });
  test(`${strategy}: cached quota-only pool returns bounded 429 and earliest reset, without dispatch`, async () => {
    const connections = await Promise.all([
      account(1),
      account(2),
      account(3, { isActive: false }),
    ]);
    const now = Date.now();
    connections.slice(0, 2).forEach((connection, index) =>
      setQuotaCache(connection.id, "codex", {
        session: {
          remainingPercentage: 2,
          resetAt: new Date(now + (index ? 120000 : 600000)).toISOString(),
          displayName: "Session",
          windowSeconds: 18000,
        },
        weekly: {
          remainingPercentage: 50,
          resetAt: new Date(now + 86400000).toISOString(),
          displayName: "Weekly",
          windowSeconds: 604800,
        },
      })
    );
    const response = await request(strategy);
    const body = await response.json();
    assert.equal(response.status, 429, JSON.stringify(body));
    const retry = Number(response.headers.get("retry-after"));
    assert.ok(retry >= 110 && retry <= 120, `expected earliest reset, got ${retry}`);
    for (const connection of connections)
      assert.ok(
        body.error.message.includes(connection.id.slice(0, 8)),
        "every account must be listed"
      );
    assert.match(body.error.message, /Session \(5h\) usage 98%/);
    assert.match(body.error.message, /disabled/);
  });

  test(`${strategy}: mixed quota, disabled, model rule and cooldown lists every account`, async () => {
    const connections = await Promise.all([
      account(1),
      account(2, { isActive: false }),
      account(3, {
        providerSpecificData: { workspaceId: "fixture-3", excludedModels: ["gpt-6.1-sol-medium"] },
      }),
      account(4, { rateLimitedUntil: new Date(Date.now() + 600000).toISOString(), errorCode: 503 }),
    ]);
    setQuotaCache(connections[0].id, "codex", {
      session: {
        remainingPercentage: 0,
        resetAt: new Date(Date.now() + 600000).toISOString(),
        displayName: "Session",
        windowSeconds: 18000,
      },
    });
    const response = await request(strategy);
    const body = await response.json();
    assert.equal(response.status, strategy === "priority" ? 429 : 503, JSON.stringify(body));
    for (const connection of connections)
      assert.ok(
        body.error.message.includes(connection.id.slice(0, 8)),
        "every account must be listed"
      );
    for (const reason of ["quota:", "disabled", "model not supported", "cooldown"])
      assert.ok(body.error.message.includes(reason), reason);
  });
}

test("quota Retry-After clamps at a day, has a finite missing-reset fallback and keeps mixed status", () => {
  const now = Date.now();
  assert.equal(
    quotaSkipRetryAfter(
      [
        {
          provider: "codex",
          reason: "quota:Session 100%",
          resetAt: new Date(now + 7 * 86400000).toISOString(),
        },
      ],
      now
    ),
    86400
  );
  assert.equal(
    quotaSkipRetryAfter([{ provider: "codex", reason: "quota:Session 100%" }], now),
    300
  );
  assert.equal(quotaSkipRetryAfter([{ provider: "codex", reason: "cooldown" }], now), null);
  assert.equal(
    quotaSkipRetryAfter(
      [
        { provider: "codex", reason: "quota:Session 100%" },
        { provider: "codex", reason: "model not supported" },
      ],
      now
    ),
    null
  );
  const rows = Array.from({ length: 8 }, (_, index) => ({
    provider: "codex",
    reason: `safety-excluded conn:fixture${index}`,
  }));
  assert.match(formatQuotaSkipMessage(rows)!, /fixture7/);
});
