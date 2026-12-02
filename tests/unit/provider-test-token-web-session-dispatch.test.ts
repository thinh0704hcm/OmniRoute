import test from "node:test";
import assert from "node:assert/strict";
import "../_setup/isolateDataDir.ts";

const { shouldUseApiKeyConnectionTest } =
  await import("../../src/app/api/providers/[id]/test/webSessionTestDispatch.ts");

test("normal API-key connections keep the API-key test path", () => {
  assert.equal(shouldUseApiKeyConnectionTest("apikey", "openai"), true);
});

test("token-kind cookie-auth web sessions use the API-key test path", () => {
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "deepseek-web"), true);

  assert.equal(shouldUseApiKeyConnectionTest("cookie", "zai-web"), true);
});

test("cookie-kind web sessions do not use the API-key test path", () => {
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "perplexity-web"), false);

  assert.equal(shouldUseApiKeyConnectionTest("cookie", "claude-web"), false);
});

test("token-kind web sessions WITHOUT a token-aware validator stay off the API-key test path", () => {
  // promptql and microsoft-designer-web are `kind: "token"` in
  // WEB_SESSION_CREDENTIAL_REQUIREMENTS, but neither has an entry in validation.ts's
  // SPECIALTY_VALIDATORS map (nor a token-aware branch like zai-web's). Routing them through
  // the API-key test path would dispatch to the generic cookie probe, which sends the
  // stored token as a `Cookie` header and treats most non-401/403 responses as valid —
  // an invalid token could be reported as a healthy connection.
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "promptql"), false);

  // Same reasoning applies to the remaining token-kind provider with no validator.
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "t3-chat-web"), false);
  // Retired provider ids also stay off every credential-test path.
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "hailuo-web"), false);
});

test("every token-kind web session with a real token-aware validator uses the API-key test path", () => {
  for (const providerId of [
    "deepseek-web",
    "kimi-web",
    "tinycms-web",
    "copilot-m365-web",
    "copilot-web",
    "zai-web",
  ]) {
    assert.equal(shouldUseApiKeyConnectionTest("cookie", providerId), true, providerId);
  }
});

test("retired Microsoft Designer cannot regain the positive web-session test path", () => {
  assert.equal(shouldUseApiKeyConnectionTest("cookie", "microsoft-designer-web"), false);
});

test("other auth types are not broadened", () => {
  assert.equal(shouldUseApiKeyConnectionTest("oauth", "deepseek-web"), false);

  assert.equal(shouldUseApiKeyConnectionTest(null, "deepseek-web"), false);
});

test("Codex Web and Gemini Task use the browser validator for stored cookie rows", () => {
  for (const provider of ["chatgpt-web-codex", "gemini-web-task"]) {
    assert.equal(shouldUseApiKeyConnectionTest("cookie", provider), true);
    assert.equal(shouldUseApiKeyConnectionTest("apikey", provider), true);
  }
});

test("a remote browser health check defers without changing connection health", async (t) => {
  const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
  const { createProviderConnection, getProviderConnectionById } =
    await import("../../src/lib/db/providers.ts");
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  t.after(() => resetDbInstance());
  const oldEndpoint = process.env.CHATGPT_WEB_CODEX_CDP_URL;
  delete process.env.CHATGPT_WEB_CODEX_CDP_URL;
  t.after(() => {
    if (oldEndpoint !== undefined) process.env.CHATGPT_WEB_CODEX_CDP_URL = oldEndpoint;
  });
  for (const provider of ["chatgpt-web-codex", "gemini-web-task"]) {
    const created = await createProviderConnection({
      provider,
      authType: "cookie",
      name: provider,
      apiKey: "fixture",
      isActive: false,
    });
    const id = String(created.id);
    const initial = await getProviderConnectionById(id);
    const result = await testSingleConnection(id, undefined, { allowLocalSpawn: false });
    assert.equal("skipped" in result && result.skipped, true);
    assert.match(result.error ?? "", /from the OmniRoute host/i);
    const current = await getProviderConnectionById(id);
    assert.equal(current?.isActive, false);
    assert.equal(current?.testStatus, initial?.testStatus);
    assert.equal(current?.rateLimitedUntil, initial?.rateLimitedUntil);
  }
});
