import {
  isProviderSafetyRefusalBody,
  matchProviderSafetyStop,
} from "@omniroute/open-sse/utils/providerSafety.ts";
import { readResponseTextWithinCap } from "@omniroute/open-sse/utils/responseBodyCap.ts";

// The same client Request reaches every combo target/retry; a new request starts clean.
const requests = new WeakMap<Request, Map<string, Map<string, Response>>>();

export function getRequestProviderSafetyExclusions(
  request: Request,
  provider: string
): Map<string, Response> {
  let providers = requests.get(request);
  if (!providers) {
    providers = new Map();
    requests.set(request, providers);
  }
  let refusals = providers.get(provider);
  if (!refusals) {
    refusals = new Map();
    providers.set(provider, refusals);
  }
  return refusals;
}
export async function isChatProviderSafetyRefusal(result: {
  status: number;
  errorCode?: unknown;
  errorType?: unknown;
  rawMessage?: unknown;
  error?: unknown;
  upstreamErrorBody?: unknown;
  response: Response;
}): Promise<boolean> {
  if (result.status !== 400 && result.status !== 403) return false;
  if (
    matchProviderSafetyStop({
      status: result.status,
      code: result.errorCode,
      type: result.errorType,
      message: result.rawMessage ?? result.error,
    }) ||
    isProviderSafetyRefusalBody(result.status, result.upstreamErrorBody)
  )
    return true;
  // Streaming errors retain the original structured refusal only in upstream_details.
  try {
    const body = JSON.parse(await readResponseTextWithinCap(result.response.clone()));
    return isProviderSafetyRefusalBody(result.status, body.upstream_details);
  } catch {
    return false;
  }
}
