import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  getWebAccountOperatorAction,
  getWebAccountOperatorProgress,
} from "@/lib/providers/webAccountOperatorAction";
import {
  DASHBOARD_SESSION_COOKIE,
  mintDashboardSessionToken,
} from "@/shared/utils/dashboardSessionToken";

test("phone progress requires the originating dashboard session and action IDs cannot be replayed", async (t) => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "fixture-only-dashboard-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  });
  const secret = new TextEncoder().encode(process.env.JWT_SECRET);
  const owner = await mintDashboardSessionToken(secret);
  const other = await mintDashboardSessionToken(secret);
  const id = randomUUID();
  const makeRequest = (session?: string) =>
    Object.assign(
      new Request("http://localhost/api/providers/validate", {
        headers: {
          "x-omniroute-web-login-action": id,
          ...(session ? { cookie: `${DASHBOARD_SESSION_COOKIE}=${session}` } : {}),
        },
      }),
      { socket: { remoteAddress: "172.17.0.1" } }
    );
  assert.equal(await getWebAccountOperatorAction(makeRequest()), undefined);
  assert.equal(await getWebAccountOperatorProgress(makeRequest(), id), null);
  const request = makeRequest(owner);
  const action = (await getWebAccountOperatorAction(request))?.begin();
  assert.ok(action);
  action.onPhoneApproval("42");
  assert.deepEqual(await getWebAccountOperatorProgress(request, id), {
    status: "waiting_for_phone_approval",
    matchNumber: "42",
  });
  assert.deepEqual(await getWebAccountOperatorProgress(makeRequest(other), id), {
    status: "pending",
  });
  action.finish();
  assert.deepEqual(await getWebAccountOperatorProgress(request, id), { status: "pending" });
  assert.equal((await getWebAccountOperatorAction(request))?.begin(), undefined);
});
