import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-rotate-probe-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const tokenHealthCheck = await import("../../src/lib/tokenHealthCheck.ts");

const ORIGINAL_FETCH = globalThis.fetch;
const DAY_MS = 24 * 60 * 60 * 1000;
const INITIAL_COOKIE = "__Secure-1PSID=psid-1; __Secure-1PSIDTS=old-ts; NID=keep";
const ROTATED_COOKIE = "__Secure-1PSID=psid-1; __Secure-1PSIDTS=rotated-ts; NID=keep";

async function resetStorage() {
  core.resetDbInstance();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      break;
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code;
      if ((code === "EBUSY" || code === "EPERM") && attempt < 9) {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      } else {
        throw error;
      }
    }
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.after(async () => {
  globalThis.fetch = ORIGINAL_FETCH;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

type RecordedCall = {
  url: string;
  method: string;
  cookie: string | null;
};

async function createIdleGeminiConnection(name: string) {
  const idleSince = new Date(Date.now() - DAY_MS - 60_000).toISOString();
  return providersDb.createProviderConnection({
    provider: "gemini-web",
    authType: "cookie",
    name,
    apiKey: INITIAL_COOKIE,
    healthCheckInterval: 60,
    lastHealthCheckAt: null,
    lastUsedAt: idleSince,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { keep: true },
  });
}

test("checkConnection rotates idle Gemini cookie first, then probes with the rotated cookie", async (t) => {
  await resetStorage();
  const calls: RecordedCall[] = [];
  t.after(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });
  globalThis.fetch = (async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    calls.push({ url, method, cookie: headers.get("cookie") });

    if (url === "https://accounts.google.com/RotateCookies") {
      return new Response("", {
        status: 200,
        headers: {
          "set-cookie": "__Secure-1PSIDTS=rotated-ts; Path=/; Secure",
        },
      });
    }
    if (url === "https://gemini.google.com/app/models") {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const conn = await createIdleGeminiConnection("Gemini Rotate Healthy");
  await tokenHealthCheck.checkConnection(conn);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://accounts.google.com/RotateCookies");
  assert.equal(calls[0].cookie, "__Secure-1PSID=psid-1; __Secure-1PSIDTS=old-ts");

  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].url, "https://gemini.google.com/app/models");
  assert.equal(calls[1].cookie, ROTATED_COOKIE);

  const updated = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(updated?.apiKey, ROTATED_COOKIE);
  assert.equal(updated?.testStatus, "active");
  assert.ok(updated?.lastHealthCheckAt, "lastHealthCheckAt must be stamped");
  assert.equal(
    typeof (updated?.providerSpecificData as Record<string, unknown> | undefined)
      ?.lastCookieRotationAt,
    "string"
  );
  assert.equal((updated?.providerSpecificData as Record<string, unknown> | undefined)?.keep, true);
});

test("checkConnection marks Gemini expired on post-rotation 401 while keeping the rotated cookie", async (t) => {
  await resetStorage();
  const calls: RecordedCall[] = [];
  t.after(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });
  globalThis.fetch = (async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    calls.push({ url, method, cookie: headers.get("cookie") });

    if (url === "https://accounts.google.com/RotateCookies") {
      return new Response("", {
        status: 200,
        headers: {
          "set-cookie": "__Secure-1PSIDTS=rotated-ts; Path=/; Secure",
        },
      });
    }
    if (url === "https://gemini.google.com/app/models") {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const conn = await createIdleGeminiConnection("Gemini Rotate 401");
  await tokenHealthCheck.checkConnection(conn);

  assert.equal(calls.length, 2);
  assert.equal(calls[1].cookie, ROTATED_COOKIE);

  const updated = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(updated?.apiKey, ROTATED_COOKIE);
  assert.equal(updated?.testStatus, "expired");
  assert.equal(updated?.errorCode, "session_expired");
  assert.equal(updated?.lastErrorType, "session_expired");
  assert.equal(updated?.lastErrorSource, "webcookie");
});

test("checkConnection still probes with the original cookie when RotateCookies fails", async (t) => {
  await resetStorage();
  const calls: RecordedCall[] = [];
  t.after(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });
  globalThis.fetch = (async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    calls.push({ url, method, cookie: headers.get("cookie") });

    if (url === "https://accounts.google.com/RotateCookies") {
      return new Response("", { status: 500 });
    }
    if (url === "https://gemini.google.com/app/models") {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const conn = await createIdleGeminiConnection("Gemini Rotate 500");
  await tokenHealthCheck.checkConnection(conn);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://accounts.google.com/RotateCookies");
  assert.equal(calls[1].url, "https://gemini.google.com/app/models");
  assert.equal(calls[1].cookie, INITIAL_COOKIE);

  const updated = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(updated?.apiKey, INITIAL_COOKIE);
  assert.equal(updated?.testStatus, "active");
  assert.ok(updated?.lastHealthCheckAt, "lastHealthCheckAt must be stamped");
});
