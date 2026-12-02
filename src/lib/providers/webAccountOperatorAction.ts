import { createHash } from "node:crypto";
import { getRequestPeerLocality, isDashboardSessionAuthenticated } from "@/shared/utils/apiAuth";

const ACTION_HEADER = "x-omniroute-web-login-action";
const ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const TTL = 300_000;
type Action = { owner: string; expires: number; waiting: boolean; matchNumber?: string };
const globalActions = globalThis as typeof globalThis & {
  omniWebAccountOperatorActions?: Map<string, Action>;
};
const actions = (globalActions.omniWebAccountOperatorActions ??= new Map());

function sessionOwner(request: Request): string {
  return createHash("sha256")
    .update(request.headers.get("cookie") ?? "")
    .digest("hex");
}

export async function getWebAccountOperatorAction(request: Request) {
  const id = request.headers.get(ACTION_HEADER);
  if (!id || !ID.test(id) || getRequestPeerLocality(request) === "remote") return undefined;
  if (!(await isDashboardSessionAuthenticated(request))) return undefined;
  return {
    signal: request.signal,
    begin() {
      const now = Date.now();
      for (const [key, action] of actions) {
        if (action.expires <= now) actions.delete(key);
      }
      if (actions.has(id) || actions.size >= 128) return undefined;
      const action: Action = { owner: sessionOwner(request), expires: now + TTL, waiting: false };
      actions.set(id, action);
      const stop = () => {
        action.waiting = false;
        delete action.matchNumber;
      };
      request.signal.addEventListener("abort", stop, { once: true });
      return {
        onPhoneApproval(matchNumber?: string) {
          if (request.signal.aborted) return;
          action.waiting = true;
          if (matchNumber && /^\d{1,3}$/.test(matchNumber)) action.matchNumber = matchNumber;
        },
        finish() {
          request.signal.removeEventListener("abort", stop);
          stop();
        },
      };
    },
  };
}

export async function getWebAccountOperatorProgress(request: Request, id: string) {
  if (!(await isDashboardSessionAuthenticated(request))) return null;
  const action = ID.test(id) ? actions.get(id) : undefined;
  if (!action?.waiting || action.expires <= Date.now() || action.owner !== sessionOwner(request)) {
    return { status: "pending" };
  }
  return {
    status: "waiting_for_phone_approval",
    ...(action.matchNumber ? { matchNumber: action.matchNumber } : {}),
  };
}
