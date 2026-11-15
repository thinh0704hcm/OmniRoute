import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-advisor-routing-"));
process.env.DATA_DIR = dataDir;
process.env.APP_LOG_TO_FILE = "false";
const advisorTools = await import("../../open-sse/handlers/chatCore/claudeAdvisorTool.ts");
const { buildClaudePassthroughBody } =
  await import("../../open-sse/handlers/chatCore/claudePassthroughBody.ts");
const core = await import("../../src/lib/db/core.ts");
const combos = await import("../../src/lib/db/combos.ts");
const models = await import("../../src/lib/db/models.ts");
const nodes = await import("../../src/lib/db/providers/nodes.ts");
test.after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const advisor = (model: string) => ({ type: "advisor_20260301", name: "advisor", model });
function request(tools: unknown[]) {
  return {
    model: "claude-opus-5-5",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 128,
    tools,
  };
}
function upstream(body: Record<string, unknown>, provider: string) {
  return buildClaudePassthroughBody({
    body,
    provider,
    clientHeaders: {},
    isClaudeCodeSemanticPassthrough: false,
    effectiveModel: "claude-opus-5-5",
    targetFormat: "claude",
    preserveCacheControl: true,
    normalizeClaudeUpstreamMessages: () => {},
    applyReasoningRuleDirective: (value) => value,
  });
}
const toolModels = (body: Record<string, unknown>) =>
  (body.tools as Array<Record<string, unknown>>).map((tool) => tool.model);

test("native Anthropic and compatible upstream bodies normalize advisor aliases and effort/context suffixes", () => {
  for (const provider of [
    "claude",
    "anthropic",
    "anthropic-compatible-hh",
    "anthropic-compatible-cc-hh",
  ]) {
    assert.deepEqual(
      toolModels(
        upstream(
          request([
            advisor("claude-opus-5.5"),
            advisor("hh/claude-opus-5-5-high[1M]"),
            advisor("claude-opus-5-5"),
          ]),
          provider
        )
      ),
      ["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"]
    );
  }
});

test("native advisor combo and model aliases resolve through existing gateway routing", async () => {
  await combos.createCombo({
    name: "claude-opus-5.5",
    strategy: "priority",
    models: ["claude/claude-opus-5-5-high", "hh/claude-opus-5-5[1M]"],
  });
  await combos.createCombo({
    name: "advisor-team",
    strategy: "priority",
    models: ["claude-opus-5.5"],
  });
  await models.setModelAlias("advisor-alias", {
    provider: "claude",
    model: "claude-sonnet-5-5-high",
  });
  const original = request([
    advisor("advisor-team"),
    advisor("advisor-alias"),
    advisor("claude-opus-5.5[1M]"),
  ]);
  const prepared = await advisorTools.resolveNativeAdvisorToolModels(original, "claude");
  assert.deepEqual(toolModels(upstream(prepared, "claude")), [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
  ]);
  assert.deepEqual(
    toolModels(original),
    ["advisor-team", "advisor-alias", "claude-opus-5.5[1M]"],
    "fallback request remains untouched"
  );
});

test("HHTech aliases resolve using the configured Anthropic-compatible node", async () => {
  await nodes.createProviderNode({
    id: "anthropic-compatible-advisor-fixture",
    type: "anthropic-compatible",
    name: "Fixture HHTech",
    prefix: "hh",
    baseUrl: "https://fixture.invalid/v1",
  });
  const prepared = await advisorTools.resolveNativeAdvisorToolModels(
    request([advisor("hh/claude-opus-5-5[1M]")]),
    "anthropic-compatible-advisor-fixture"
  );
  assert.deepEqual(toolModels(upstream(prepared, "anthropic-compatible-advisor-fixture")), [
    "claude-opus-5-5",
  ]);
});

test("unresolvable advisor aliases are removed with the existing warning, ordinary tools stay", async () => {
  const warnings: unknown[][] = [];
  const ordinary = { name: "read", input_schema: { type: "object" } };
  const prepared = await advisorTools.resolveNativeAdvisorToolModels(
    request([advisor("no-such-advisor-alias"), ordinary]),
    "claude",
    { warn: (...args: unknown[]) => warnings.push(args) }
  );
  assert.deepEqual(prepared.tools, [ordinary]);
  assert.deepEqual(warnings, [
    ["ADVISOR", "Advisor tool dropped: configured advisor model is unavailable"],
  ]);
});

test("non-Claude emulation input is unchanged and native provider classification excludes Gemini", async () => {
  const original = request([advisor("advisor-team")]);
  assert.equal(await advisorTools.resolveNativeAdvisorToolModels(original, "gemini"), original);
  for (const provider of [
    "claude",
    "anthropic",
    "anthropic-compatible-hh",
    "anthropic-compatible-cc-hh",
  ])
    assert.equal(advisorTools.isNativeAdvisorProvider(provider), true);
  assert.equal(advisorTools.isNativeAdvisorProvider("gemini"), false);
});

test("native model ids remain valid without a catalog or numeric model-name pattern", async () => {
  const original = request([advisor("claude-fable-preview"), advisor("claude-custom-build-high")]);
  const prepared = await advisorTools.resolveNativeAdvisorToolModels(original, "claude");
  assert.deepEqual(toolModels(prepared), ["claude-fable-preview", "claude-custom-build-high"]);
  await models.setModelAlias("opaque-native-advisor", {
    provider: "claude",
    model: "private-advisor-deployment",
  });
  const aliased = await advisorTools.resolveNativeAdvisorToolModels(
    request([advisor("opaque-native-advisor")]),
    "claude"
  );
  assert.deepEqual(toolModels(aliased), ["private-advisor-deployment"]);
});

test("resolver failures preserve the advisor declaration and report a bounded warning", async () => {
  const warnings: unknown[][] = [];
  const original = request([advisor("gemini-cli/claude-opus-5-5")]);
  const prepared = await advisorTools.resolveNativeAdvisorToolModels(original, "claude", {
    warn: (...args: unknown[]) => warnings.push(args),
  });
  assert.deepEqual(prepared.tools, original.tools);
  assert.deepEqual(warnings, [
    ["ADVISOR", "Advisor model resolution failed; preserving the native declaration"],
  ]);
});
