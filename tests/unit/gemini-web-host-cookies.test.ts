import test from "node:test";
import assert from "node:assert/strict";
import { toGeminiBrowserCookies } from "../../open-sse/executors/gemini-web.ts";

test("__Host- cookies are bound by URL, never by Domain", () => {
  const [host, secure] = toGeminiBrowserCookies([
    { name: "__Host-GAPS", value: "a" },
    { name: "__Secure-1PSID", value: "b" },
  ]);
  assert.deepEqual(host, {
    name: "__Host-GAPS",
    value: "a",
    url: "https://gemini.google.com",
    secure: true,
  });
  assert.deepEqual(secure, {
    name: "__Secure-1PSID",
    value: "b",
    domain: ".google.com",
    path: "/",
    secure: true,
  });
});
