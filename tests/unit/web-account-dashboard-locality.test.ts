import assert from "node:assert/strict";
import test from "node:test";
import { validateProviderApiKey } from "../../src/lib/providers/validation.ts";
import { PEER_IP_HEADER, VIA_PROXY_HEADER } from "../../src/server/authz/headers.ts";
import { getRequestPeerLocality } from "../../src/shared/utils/apiAuth.ts";

test("a direct published bridge port is LAN; a proxy hop can block host-dashboard sign-in", async (t) => {
  const stamp = "fixture-peer-stamp";
  const oldStamp = process.env.OMNIROUTE_PEER_STAMP_TOKEN;
  const oldEncryption = process.env.STORAGE_ENCRYPTION_KEY;
  process.env.OMNIROUTE_PEER_STAMP_TOKEN = stamp;
  process.env.STORAGE_ENCRYPTION_KEY = "fixture-locality-encryption-key";
  t.after(() => {
    if (oldStamp === undefined) delete process.env.OMNIROUTE_PEER_STAMP_TOKEN;
    else process.env.OMNIROUTE_PEER_STAMP_TOKEN = oldStamp;
    if (oldEncryption === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
    else process.env.STORAGE_ENCRYPTION_KEY = oldEncryption;
  });
  const request = (viaProxy: boolean) =>
    new Request("http://localhost:20128/api/providers/validate", {
      headers: {
        [PEER_IP_HEADER]: `${stamp}|172.17.0.1`,
        [VIA_PROXY_HEADER]: `${stamp}|${viaProxy ? 1 : 0}`,
      },
    });
  assert.equal(getRequestPeerLocality(request(false)), "lan");
  assert.equal(getRequestPeerLocality(request(true)), "remote");
  assert.equal(getRequestPeerLocality(new Request(request(false).url)), "remote");
  const result = await validateProviderApiKey({
    provider: "chatgpt-web-codex",
    apiKey:
      "login:" +
      JSON.stringify({
        account: "peer-test@example.invalid",
        password: "fixture-only",
        totpSeed: "A".repeat(16),
      }),
    allowLocalSpawn: getRequestPeerLocality(request(true)) !== "remote",
  });
  assert.equal(result.error, "Verify browser account sign-in from the OmniRoute host.");
});
