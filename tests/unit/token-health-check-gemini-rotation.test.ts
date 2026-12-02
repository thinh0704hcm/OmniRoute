import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GEMINI_ROTATE_COOKIES_BODY,
  GEMINI_ROTATE_COOKIES_URL,
  readRotatedPsidts,
  rotateGeminiCookieIfIdle,
} from "../../src/lib/tokenHealthCheckGeminiRotation.ts";

const NOW = "2026-12-02T12:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const COOKIE = "__Secure-1PSID=psid-value; __Secure-1PSIDTS=old-ts; NID=keep";

type Params = Parameters<typeof rotateGeminiCookieIfIdle>[0];
type FetchCall = { url: string; init: RequestInit };

function response(status: number, setCookies: string[] = []) {
  const headers = new Headers();
  for (const value of setCookies) headers.append("set-cookie", value);
  return new Response("", { status, headers });
}

function setup(over: Partial<Params> = {}, res = response(200)) {
  const calls: FetchCall[] = [];
  const writes: Array<Record<string, unknown>> = [];
  const params: Params = {
    conn: {
      id: "g1",
      provider: "gemini-web",
      apiKey: COOKIE,
      providerSpecificData: { keep: true },
      lastUsedAt: null,
    },
    now: NOW,
    logWarn: () => {},
    logPrefix: "[Test]",
    intervalMs: DAY_MS,
    resolveProxyFn: async () => ({ proxyConfig: null, blocked: false }),
    runInProxyFn: async (_proxy, fn) => fn(),
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return res;
    },
    persistFn: async (_id, data) => {
      writes.push(data as Record<string, unknown>);
      return null;
    },
    ...over,
  };
  return { params, calls, writes };
}

describe("Gemini idle cookie rotation", () => {
  it("posts the upstream RotateCookies request with only the auth cookies", async () => {
    const { params, calls } = setup();
    await rotateGeminiCookieIfIdle(params);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_ROTATE_COOKIES_URL);
    assert.equal(GEMINI_ROTATE_COOKIES_URL, "https://accounts.google.com/RotateCookies");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.body, GEMINI_ROTATE_COOKIES_BODY);
    assert.equal(GEMINI_ROTATE_COOKIES_BODY, '[000,"-0000000000000000000"]');
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("cookie"), "__Secure-1PSID=psid-value; __Secure-1PSIDTS=old-ts");
    assert.ok(calls[0].init.signal, "request must carry a timeout signal");
  });

  it("merges only the new __Secure-1PSIDTS from multiple Set-Cookie headers", async () => {
    const { params, writes } = setup(
      {},
      response(200, [
        "OTHER=x; Expires=Wed, 02 Dec 2026 12:00:00 GMT; Path=/",
        "__Secure-1PSIDTS=new-ts; Expires=Thu, 02 Dec 2027 12:00:00 GMT; Domain=.google.com; Secure",
        "__Secure-3PSIDTS=ignored; Path=/",
      ])
    );
    const rotated = await rotateGeminiCookieIfIdle(params);
    assert.equal(rotated, "__Secure-1PSID=psid-value; __Secure-1PSIDTS=new-ts; NID=keep");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].apiKey, rotated);
    assert.deepEqual(writes[0].providerSpecificData, { keep: true, lastCookieRotationAt: NOW });
    assert.equal("testStatus" in writes[0], false);
  });

  it("parses the PSIDTS value out of Set-Cookie lines", () => {
    assert.equal(
      readRotatedPsidts(["a=b", "__Secure-1PSIDTS=v1; Expires=Thu, 02 Dec 2027 12:00:00 GMT"]),
      "v1"
    );
    assert.equal(readRotatedPsidts(["__Secure-3PSIDTS=v3"]), null);
    assert.equal(readRotatedPsidts([]), null);
  });

  it("a 200 without a new PSIDTS stamps the cadence but keeps the cookie", async () => {
    const { params, writes } = setup();
    assert.equal(await rotateGeminiCookieIfIdle(params), null);
    assert.equal(writes.length, 1);
    assert.equal("apiKey" in writes[0], false);
    assert.deepEqual(writes[0].providerSpecificData, { keep: true, lastCookieRotationAt: NOW });
  });

  it("a non-200 or network failure never changes the connection state", async () => {
    for (const fetchFn of [
      async () => response(401),
      async () => {
        throw new Error("network down");
      },
    ]) {
      const { params, writes } = setup({ fetchFn });
      assert.equal(await rotateGeminiCookieIfIdle(params), null);
      assert.equal(writes.length, 1);
      assert.deepEqual(Object.keys(writes[0]), ["providerSpecificData"]);
    }
  });

  it("skips connections used or rotated within the interval", async () => {
    const recent = new Date(Date.parse(NOW) - 60_000).toISOString();
    for (const conn of [
      { id: "g1", provider: "gemini-web", apiKey: COOKIE, lastUsedAt: recent },
      {
        id: "g1",
        provider: "gemini-web",
        apiKey: COOKIE,
        providerSpecificData: { lastCookieRotationAt: recent },
      },
    ]) {
      const { params, calls, writes } = setup({ conn });
      assert.equal(await rotateGeminiCookieIfIdle(params), null);
      assert.equal(calls.length, 0);
      assert.equal(writes.length, 0);
    }
  });

  it("rotates a connection idle for longer than the interval", async () => {
    const old = new Date(Date.parse(NOW) - DAY_MS - 1).toISOString();
    const { params, calls } = setup({
      conn: { id: "g1", provider: "gemini-web-task", apiKey: COOKIE, lastUsedAt: old },
    });
    await rotateGeminiCookieIfIdle(params);
    assert.equal(calls.length, 1);
  });

  it("never sends managed login credentials, other providers or cookie-less rows", async () => {
    for (const conn of [
      {
        id: "g1",
        provider: "gemini-web-task",
        apiKey: 'login:{"account":"a@example.test","password":"x"}',
      },
      { id: "g1", provider: "claude-web", apiKey: COOKIE },
      { id: "g1", provider: "gemini-web", apiKey: "NID=only" },
    ]) {
      const { params, calls, writes } = setup({ conn });
      assert.equal(await rotateGeminiCookieIfIdle(params), null);
      assert.equal(calls.length, 0);
      assert.equal(writes.length, 0);
    }
  });

  it("skips without egress when the proxy-pool guard blocks the connection", async () => {
    const { params, calls, writes } = setup({
      resolveProxyFn: async () => ({ proxyConfig: null, blocked: true }),
    });
    assert.equal(await rotateGeminiCookieIfIdle(params), null);
    assert.equal(calls.length, 0);
    assert.equal(writes.length, 0);
  });
});
