/**
 * Redacted-safe account skip rows for ALL_TARGETS_SKIPPED bodies.
 * Connection ids are prefix-only (8 chars). Labels match AUTH / usage API.
 */

import { getQuotaCache } from "@/domain/quotaCache";
import { formatQuotaWindowLabel } from "../quotaWindowLabel.ts";
import { getComboTrace } from "./decisionTrace.ts";
import { getCodexQuotaWindowFilterForModel } from "../../config/codexQuotaScopes.ts";
import { filterCodexQuotaWindows } from "../codexQuotaWindowPolicy.ts";
import { selectAntigravityQuotaWindowNames } from "../antigravityQuotaFamily.ts";
import { claudeQuotaMatchesModel } from "../usage/claudeQuota.ts";
import type { PreDispatchExclusion } from "./pinRecovery.ts";

export type QuotaSkipTarget = {
  provider?: string;
  model?: string;
  modelStr?: string;
  // `string | null`, not `string | undefined`: ResolvedComboTarget carries null for an
  // unpinned target, and this module only reads the field. Line 29 already narrows with
  // `typeof === "string"`, so null costs nothing here (TS2345 under typecheck:core).
  connectionId?: string | null;
  executionKey?: string;
  providerSpecificData?: unknown;
};

export type QuotaSkipExclusion = {
  provider: string;
  model?: string;
  reason: string;
  resetAt?: string | null;
};

const EXHAUSTED_USED_PERCENT = 99;

export function collectQuotaWindowExclusions(targets: QuotaSkipTarget[]): QuotaSkipExclusion[] {
  const seen = new Set<string>();
  const out: QuotaSkipExclusion[] = [];

  for (const target of targets) {
    const connectionId = typeof target.connectionId === "string" ? target.connectionId : "";
    if (!connectionId) continue;
    const entry = getQuotaCache(connectionId);
    if (!entry?.quotas) continue;

    const provider =
      typeof target.provider === "string" && target.provider ? target.provider : "unknown";
    const model =
      (typeof target.modelStr === "string" && target.modelStr) ||
      (typeof target.model === "string" && target.model) ||
      undefined;
    const connPrefix = connectionId.slice(0, 8);

    let windows = { ...entry.quotas };
    if (provider === "codex") {
      const matchesScope = getCodexQuotaWindowFilterForModel(model);
      windows = filterCodexQuotaWindows(
        Object.fromEntries(Object.entries(windows).filter(([key]) => matchesScope?.(key) ?? true)),
        target.providerSpecificData
      );
    } else if (provider === "antigravity" || provider === "agy") {
      const names = selectAntigravityQuotaWindowNames(Object.keys(windows), model ?? null);
      windows = Object.fromEntries(Object.entries(windows).filter(([key]) => names.includes(key)));
    } else if (provider === "claude") {
      windows = Object.fromEntries(
        Object.entries({ ...windows, ...entry.modelQuotas }).filter(
          ([, quota]) =>
            quota.claudeQuota?.kind !== "weekly_scoped" ||
            (model && claudeQuotaMatchesModel(quota.claudeQuota, model))
        )
      );
    }

    for (const [key, quota] of Object.entries(windows)) {
      const remaining = quota.remainingPercentage;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const used = Math.max(0, Math.min(100, 100 - remaining));
      if (used < EXHAUSTED_USED_PERCENT) continue;
      if (quota.fractionReported === false) continue;

      const label = formatQuotaWindowLabel({
        key,
        displayName: quota.displayName,
        windowSeconds: quota.windowSeconds,
      });
      const reason = `quota:${label} ${Math.round(used)}% conn:${connPrefix}`;
      const dedupe = `${provider}|${model ?? ""}|${reason}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({
        provider,
        ...(model ? { model } : {}),
        reason,
        resetAt: quota.resetAt,
      });
    }
  }

  return out;
}

export function formatQuotaSkipMessage(exclusions: QuotaSkipExclusion[]): string | null {
  if (exclusions.length === 0) return null;
  const windows = [...new Set(exclusions.map((row) => row.reason))];
  return windows.join("; ");
}

/** Prefer the actual auth-gate verdict over reconstructing a reason from stale quota. */
export function collectSkippedAccounts(
  targets: QuotaSkipTarget[],
  skippedAccounts: Map<string, QuotaSkipExclusion[]> = new Map(),
  invocationId = "",
  expansionExclusions: readonly PreDispatchExclusion[] = []
): QuotaSkipExclusion[] {
  const trace = getComboTrace(invocationId);
  return [
    ...expansionExclusions.map(({ provider, model, reason, detail, resetAt }) => ({
      provider,
      model,
      reason: detail ?? reason,
      resetAt,
    })),
    ...targets.flatMap((target) => {
      const accounts = skippedAccounts.get(target.executionKey ?? "");
      if (accounts?.length) return accounts;
      const decision = trace?.decisions
        .filter(
          (entry) =>
            entry.step === target.executionKey && entry.decision === "skipped_before_dispatch"
        )
        .at(-1);
      if (decision?.reason === "quota_cutoff") {
        const quota = collectQuotaWindowExclusions([target]);
        if (quota.length) return quota;
      }
      const model = target.modelStr ?? target.model;
      return [
        {
          provider: target.provider || "unknown",
          ...(model ? { model } : {}),
          reason: `${decision?.reason ?? "availability"}${target.connectionId ? ` conn:${target.connectionId.slice(0, 8)}` : ""}`,
        },
      ];
    }),
  ];
}

/** Only a quota-only executable pool changes status; mixed skip causes retain their status. */
export function quotaSkipRetryAfter(
  exclusions: QuotaSkipExclusion[],
  now = Date.now()
): number | null {
  const executable = exclusions.filter((entry) => !entry.reason.startsWith("disabled"));
  if (!executable.length || !executable.every((entry) => entry.reason.startsWith("quota:")))
    return null;
  const resets = executable
    .map((entry) => Date.parse(entry.resetAt ?? ""))
    .filter((reset) => Number.isFinite(reset) && reset > now);
  return Math.max(
    1,
    Math.min(86400, resets.length ? Math.ceil((Math.min(...resets) - now) / 1000) : 300)
  );
}
