import type { CodexWebPickerModel } from "../../vendor/codex-chatgpt-web/codex-picker.ts";
import { splitCodexReasoningSuffix } from "../codex/reasoningSuffix.ts";

export type ChatGptWebCodexEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ChatGptWebCodexModelRoute {
  id: string;
  backendModel: "gpt-5.6-sol" | "gpt-5.6-luna";
  effort: ChatGptWebCodexEffort;
  pro: boolean;
  sol: boolean;
}

const ROUTES = new Map<string, ChatGptWebCodexModelRoute>([
  ["luna", { id: "luna", backendModel: "gpt-5.6-luna", effort: "low", pro: false, sol: false }],
  [
    "think",
    { id: "think", backendModel: "gpt-5.6-luna", effort: "medium", pro: false, sol: false },
  ],
  ["instant", { id: "instant", backendModel: "gpt-5.6-sol", effort: "low", pro: false, sol: true }],
  [
    "medium",
    { id: "medium", backendModel: "gpt-5.6-sol", effort: "medium", pro: false, sol: true },
  ],
  ["high", { id: "high", backendModel: "gpt-5.6-sol", effort: "high", pro: false, sol: true }],
  [
    "extra-high",
    { id: "extra-high", backendModel: "gpt-5.6-sol", effort: "xhigh", pro: true, sol: true },
  ],
  ["pro", { id: "pro", backendModel: "gpt-5.6-sol", effort: "max", pro: true, sol: true }],
]);

export function normalizeCodexEffortLevel(
  effort: string | undefined
): ChatGptWebCodexEffort | undefined {
  if (!effort) return undefined;
  const lower = effort.trim().toLowerCase();
  if (["low", "minimal", "off", "none", "instant"].includes(lower)) return "low";
  if (lower === "medium") return "medium";
  if (lower === "high") return "high";
  if (["xhigh", "extra-high", "extra_high", "extra"].includes(lower)) return "xhigh";
  if (["max", "ultra", "pro"].includes(lower)) return "max";
  return undefined;
}

export class IncompatibleChatGptWebCodexEffortError extends Error {}
class CodexWebPickerEffortsUnknownError extends IncompatibleChatGptWebCodexEffortError {}
class CodexWebPickerModelUnavailableError extends Error {}

const modelVersionOrder = new Intl.Collator("en", { numeric: true });

function pickerModelId(model: string): string {
  return model.toLowerCase().replace(/^(?:chatgpt-web-codex|cgpt-codex)\//, "");
}

export function isCodexWebPickerRouteCandidate(model: string): boolean {
  const id = pickerModelId(model);
  return ROUTES.has(id) || /^gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/.test(id);
}

export function requireChatGptWebCodexRoute(
  model: string,
  explicitEffort?: string
): ChatGptWebCodexModelRoute {
  const normalized = model.toLowerCase().replace(/^(?:chatgpt-web-codex|cgpt-codex)\//, "");
  const requested = normalizeCodexEffortLevel(explicitEffort);
  if (explicitEffort !== undefined && !requested) {
    throw new IncompatibleChatGptWebCodexEffortError(
      `Unsupported reasoning effort: ${explicitEffort}`
    );
  }
  const directRoute = ROUTES.get(normalized);
  const { baseModel: cleanBase, effort: suffix } = directRoute
    ? { baseModel: normalized, effort: undefined }
    : splitCodexReasoningSuffix(normalized);
  const fixed = directRoute?.effort ?? normalizeCodexEffortLevel(suffix ?? undefined);
  if (requested && fixed && requested !== fixed) {
    throw new IncompatibleChatGptWebCodexEffortError(
      `Requested reasoning effort ${explicitEffort} is incompatible with model ${normalized}`
    );
  }
  if (directRoute) return directRoute;

  const effectiveEffort = fixed ?? requested;
  if (
    cleanBase === "gpt-5.6-sol" ||
    cleanBase === "sol" ||
    cleanBase === "gpt-6.1-sol" ||
    cleanBase === "gpt-6-sol"
  ) {
    const effort = effectiveEffort ?? "high";
    const pro = effort === "xhigh" || effort === "max";
    return {
      id: normalized,
      backendModel: "gpt-5.6-sol",
      effort,
      pro,
      sol: true,
    };
  }

  if (cleanBase === "gpt-5.6-luna" || cleanBase === "luna") {
    const effort = effectiveEffort ?? "low";
    if (effort !== "low" && effort !== "medium") {
      throw new IncompatibleChatGptWebCodexEffortError(
        `Requested reasoning effort ${effort} is incompatible with model ${normalized}`
      );
    }
    return {
      id: normalized,
      backendModel: "gpt-5.6-luna",
      effort,
      pro: false,
      sol: false,
    };
  }

  throw new Error(`Unsupported ChatGPT Web (Codex) model: ${model}`);
}

export function reasoningEffortOf(body: Record<string, unknown>): string | undefined {
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
    const effort = (reasoning as Record<string, unknown>).effort;
    return typeof effort === "string" ? effort : undefined;
  }
  const effort = body.reasoning_effort;
  return typeof effort === "string" ? effort : undefined;
}

function requestedPickerEffort(
  id: string,
  explicitEffort: string | undefined,
  fixed: ChatGptWebCodexEffort | undefined
) {
  const requested = normalizeCodexEffortLevel(explicitEffort);
  if ((explicitEffort !== undefined && !requested) || (fixed && requested && fixed !== requested)) {
    throw new IncompatibleChatGptWebCodexEffortError(
      `Requested reasoning effort ${explicitEffort} is incompatible with model ${id}`
    );
  }
  return fixed ?? requested;
}

export function validateCodexWebPickerEffort(model: string, explicitEffort: string | undefined) {
  const id = pickerModelId(model);
  requestedPickerEffort(id, explicitEffort, ROUTES.get(id)?.effort);
}

export function resolveCodexWebPickerRoute(
  model: string,
  explicitEffort: string | undefined,
  catalog: readonly CodexWebPickerModel[]
) {
  const id = pickerModelId(model);
  const alias = ROUTES.get(id);
  const exact = catalog.find((entry) => entry.id === id);
  const { baseModel, effort: suffix } = exact
    ? { baseModel: id, effort: undefined }
    : splitCodexReasoningSuffix(id);
  const fixed = alias?.effort ?? normalizeCodexEffortLevel(suffix ?? undefined);
  const requested = requestedPickerEffort(id, explicitEffort, fixed);
  const family = alias
    ? catalog
        .filter((candidate) => candidate.id.endsWith(alias.sol ? "-sol" : "-luna"))
        .sort((left, right) => modelVersionOrder.compare(right.id, left.id))
    : [];
  const entry =
    exact ??
    catalog.find((candidate) => candidate.id === baseModel) ??
    family.find((candidate) => fixed && candidate.efforts.includes(fixed)) ??
    family.find((candidate) => candidate.efforts.length === 0) ??
    family[0];
  if (!entry) {
    throw new CodexWebPickerModelUnavailableError(
      `The Codex web picker does not expose model ${id} for this connection.`
    );
  }
  const effort = requested ?? entry.defaultEffort;
  if (effort && !entry.efforts.includes(effort)) {
    const message = `The Codex web picker does not expose ${effort} effort for ${entry.name}.`;
    if (entry.efforts.length === 0) throw new CodexWebPickerEffortsUnknownError(message);
    throw new IncompatibleChatGptWebCodexEffortError(message);
  }
  return { id, modelId: entry.id, effort };
}

/** The per-connection browser picker can recover an absent model or an old effort snapshot. */
export async function resolveCodexWebPickerRouteWithRefresh(
  model: string,
  effort: string | undefined,
  catalog: readonly CodexWebPickerModel[],
  refresh: () => Promise<readonly CodexWebPickerModel[]>
) {
  try {
    return resolveCodexWebPickerRoute(model, effort, catalog);
  } catch (error) {
    if (
      !(error instanceof CodexWebPickerEffortsUnknownError) &&
      !(
        error instanceof CodexWebPickerModelUnavailableError &&
        isCodexWebPickerRouteCandidate(model)
      )
    ) {
      throw error;
    }
    return resolveCodexWebPickerRoute(model, effort, await refresh());
  }
}

export function readCodexWebModelCatalog(value: unknown): CodexWebPickerModel[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (
      !entry ||
      typeof entry.id !== "string" ||
      !/^gpt-[a-z0-9.-]+$/.test(entry.id) ||
      typeof entry.name !== "string" ||
      !Array.isArray(entry.efforts)
    )
      return [];
    const efforts = entry.efforts.flatMap((effort: unknown) => {
      if (typeof effort !== "string") return [];
      const known = normalizeCodexEffortLevel(effort);
      return known ? [known] : [];
    });
    const defaultEffort =
      typeof entry.defaultEffort === "string"
        ? normalizeCodexEffortLevel(entry.defaultEffort)
        : undefined;
    return [
      {
        id: entry.id,
        name: entry.name,
        efforts,
        ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
      },
    ];
  });
}
