/**
 * Anthropic's advisor server tool (`advisor_20260301`) carries its own `model`. Claude Code
 * fills it with the model name the client was configured with, which behind OmniRoute is an
 * alias such as `claude-opus-5.5` or `claude/claude-opus-5-5`. Anthropic only accepts its own
 * ids (`claude-opus-5-5`) and rejects the whole request with a 400 otherwise.
 */

import { stripContextWindowSuffix } from "../../services/model.ts";
import { resolveClaudeEffortVariantBase } from "./claudeEffortVariant.ts";

export function isNativeAdvisorProvider(provider: string | null | undefined): boolean {
  return (
    provider === "claude" ||
    provider === "anthropic" ||
    provider?.startsWith("anthropic-compatible-") === true
  );
}

/** Map an OmniRoute-style Claude model name to Anthropic's id; other names pass through. */
export function normalizeAdvisorToolModel(model: string): string {
  const name = stripContextWindowSuffix(model.trim())!.replace(/^[^/]+\/(?=claude-)/, "");
  if (!name.startsWith("claude-")) return model;
  const native = name.replace(/(\d)\.(\d)/g, "$1-$2");
  return resolveClaudeEffortVariantBase("anthropic", native)?.baseModel ?? native;
}

/** Resolve configured routes before the synchronous native passthrough boundary. */
export async function resolveNativeAdvisorToolModels(
  body: Record<string, unknown>,
  provider: string,
  log?: { warn?: (...args: unknown[]) => void } | null
): Promise<Record<string, unknown>> {
  if (!isNativeAdvisorProvider(provider) || !Array.isArray(body.tools)) return body;
  const tools: unknown[] = [];
  for (const tool of body.tools) {
    if (!tool || typeof tool !== "object") {
      tools.push(tool);
      continue;
    }
    const entry = tool as Record<string, unknown>;
    if (typeof entry.type !== "string" || !entry.type.startsWith("advisor_")) {
      tools.push(tool);
      continue;
    }
    try {
      if (typeof entry.model === "string" && entry.model.trim()) {
        const { getCombosCached } = await import("./comboContextCache.ts");
        const { getComboFromData, resolveComboTargets } =
          await import("../../services/combo/comboStructure.ts");
        const combos = (await getCombosCached()) as Parameters<typeof getComboFromData>[1];
        const requested = stripContextWindowSuffix(entry.model.trim())!;
        const combo = getComboFromData(requested, combos);
        // Native ids need not appear in OmniRoute's catalog or follow a version pattern.
        if (!combo && requested.startsWith("claude-")) {
          tools.push({ ...entry, model: normalizeAdvisorToolModel(requested) });
          continue;
        }
        const target = combo ? resolveComboTargets(combo, combos)[0]?.modelStr : requested;
        const { getModelInfo } = await import("@/sse/services/model");
        const resolved = target ? await getModelInfo(target) : null;
        if (isNativeAdvisorProvider(resolved?.provider) && typeof resolved?.model === "string") {
          tools.push({ ...entry, model: normalizeAdvisorToolModel(resolved.model) });
          continue;
        }
      }
    } catch {
      log?.warn?.("ADVISOR", "Advisor model resolution failed; preserving the native declaration");
      tools.push(tool);
      continue;
    }
    log?.warn?.("ADVISOR", "Advisor tool dropped: configured advisor model is unavailable");
  }
  return { ...body, tools };
}

/**
 * Replace every advisor tool in a Messages API body with a copy carrying Anthropic's model id.
 * The tools array and its objects are shared with the caller's request (combo fallbacks and the
 * semantic cache reuse it), so they are copied rather than edited in place.
 */
export function normalizeAdvisorToolModels(body: Record<string, unknown>): void {
  if (!Array.isArray(body.tools)) return;
  body.tools = body.tools.map((tool) => {
    if (!tool || typeof tool !== "object") return tool;
    const entry = tool as Record<string, unknown>;
    if (typeof entry.type !== "string" || !entry.type.startsWith("advisor_")) return tool;
    if (typeof entry.model !== "string") return tool;
    const model = normalizeAdvisorToolModel(entry.model);
    return model === entry.model ? tool : { ...entry, model };
  });
}
