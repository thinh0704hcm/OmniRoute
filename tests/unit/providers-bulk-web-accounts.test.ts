import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import { POST as addKeys } from "../../src/app/api/providers/bulk/route.ts";
import { POST as addSessions } from "../../src/app/api/providers/bulk-web-session/route.ts";
import { getAuditLog } from "../../src/lib/compliance/index.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";
import { getProviderConnections } from "../../src/lib/db/providers.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";

const providers = ["chatgpt-web-codex", "gemini-web-task"] as const;
const account = ["dummy", "invalid.test"].join("@");
const password = ["dummy", "pipe"].join("|");

test.before(async () => {
  await updateSettings({ requireLogin: false });
});

test.after(() => resetDbInstance());

function request(entries: unknown[], provider: string) {
  return new Request("http://127.0.0.1/api/providers/bulk", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, entries, validateKeys: false }),
  });
}

for (const [route, field] of [
  [addKeys, "apiKey"],
  [addSessions, "credential"],
] as const) {
  test(`bulk ${field} rejects malformed web account credentials before persisting them`, async () => {
    for (const provider of providers) {
      const result = await route(
        request([{ name: "Malformed", [field]: JSON.stringify({ account, password }) }], provider)
      );
      assert.equal(result.status, 200);
      const body = await result.text();
      assert.equal(body.includes(account) || body.includes(password), false);
      const parsed = JSON.parse(body);
      assert.equal(parsed.success, 0);
      assert.equal(parsed.errors[0]?.index, 0);
      assert.equal("name" in parsed.errors[0], false);
      assert.equal((await getProviderConnections({ provider })).length, 0);
    }
  });

  test(`bulk ${field} refuses multiple web-account entries before validating any`, async () => {
    const result = await route(
      request(
        ["First", "Second"].map((name) => ({ name, [field]: "fixture-token" })),
        "chatgpt-web-codex"
      )
    );
    assert.equal(result.status, 400);
    assert.equal((await getProviderConnections({ provider: "chatgpt-web-codex" })).length, 0);
  });

  test(`bulk ${field} does not accept an email as a display name`, async () => {
    const provider = "gemini-web-task";
    const result = await route(request([{ name: account, [field]: "fixture-token" }], provider));
    const body = await result.text();
    assert.equal(body.includes(account) || body.includes("fixture-token"), false);
    assert.equal(JSON.parse(body).errors[0]?.index, 0);
    assert.equal((await getProviderConnections({ provider })).length, 0);
  });
}

test("the generic bulk route still accepts multiple keys with validation disabled", async () => {
  const result = await addKeys(
    request(
      ["First", "Second"].map((name) => ({ name, apiKey: "fixture-token" })),
      "openai"
    )
  );
  assert.equal(result.status, 200);
  const parsed = await result.json();
  assert.equal(parsed.success, 2);
  assert.equal(
    parsed.created.some((entry: Record<string, unknown>) => "apiKey" in entry),
    false
  );
});

const { chromium } = await loadPatchright();
const chromePath = [
  process.env.CHATGPT_WEB_CODEX_CHROME_PATH,
  chromium.executablePath(),
  "/usr/bin/chromium",
].find((path): path is string => Boolean(path && existsSync(path)));

test(
  "Codex bulk serializes verification across routes, finalizes verified cookies, and stops on failure",
  { timeout: 45_000, skip: !chromePath && "Chromium is unavailable" },
  async (t) => {
    const previousHeadless = process.env.CHATGPT_WEB_CODEX_HEADLESS;
    process.env.CHATGPT_WEB_CODEX_HEADLESS = "1";
    t.after(() => {
      if (previousHeadless === undefined) delete process.env.CHATGPT_WEB_CODEX_HEADLESS;
      else process.env.CHATGPT_WEB_CODEX_HEADLESS = previousHeadless;
    });

    let html = await readFile(
      new URL("../integration/fixtures/chatgpt-web-codex.html", import.meta.url),
      "utf8"
    );
    const started = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const launch = chromium.launch.bind(chromium);
    const open = t.mock.method(chromium, "launch", async () => {
      started.resolve();
      await unblock.promise;
      const browser = await launch({ executablePath: chromePath, headless: true });
      const createContext = browser.newContext.bind(browser);
      t.mock.method(browser, "newContext", async (options) => {
        const context = await createContext(options);
        await context.route("**/*", (route) =>
          route.request().url() === "https://chatgpt.com/"
            ? route.fulfill({ contentType: "text/html", body: html })
            : route.abort()
        );
        return context;
      });
      return browser;
    });

    const provider = "chatgpt-web-codex";
    const submitting = addKeys(request([{ name: "Verified", apiKey: "fixture-token" }], provider));
    await started.promise;
    try {
      const busy = await addSessions(
        request([{ name: "Busy", credential: "another-fixture-token" }], provider)
      );
      assert.equal((await busy.json()).errors[0]?.stop, true);
      assert.equal(open.mock.callCount(), 1);
    } finally {
      unblock.resolve();
    }
    const accepted = await submitting;
    const result = await accepted.text();
    assert.equal(JSON.parse(result).success, 1);
    assert.equal(result.includes("Verified") || result.includes("fixture-token"), false);
    const saved = await getProviderConnections({ provider });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].providerSpecificData?.browserVerified, true);
    assert.equal(saved[0].providerSpecificData?.solAvailable, true);
    assert.equal(saved[0].providerSpecificData?.proAvailable, false);
    assert.equal(
      JSON.stringify(saved[0].providerSpecificData?.codexWebModels).includes("gpt-6.2-sol"),
      true
    );
    assert.equal("validationId" in (saved[0].providerSpecificData || {}), false);
    assert.equal(Array.isArray(JSON.parse(String(saved[0].apiKey)).storageState?.cookies), true);
    const audit = getAuditLog({ action: "provider.credentials.created" }).find(
      (row) => row.target === `${provider}:${saved[0].id}`
    );
    assert.ok(audit);
    const auditJson = JSON.stringify(audit);
    assert.equal(auditJson.includes("Verified") || auditJson.includes("fixture-token"), false);

    html = '<a href="/auth/login">Log in</a>';
    const rejected = await addSessions(
      request([{ name: "Rejected", credential: "expired-fixture-token" }], provider)
    );
    const failure = await rejected.text();
    assert.equal(failure.includes("expired-fixture-token"), false);
    assert.equal(JSON.parse(failure).errors[0]?.stop, true);
    assert.equal(
      JSON.parse(failure).errors[0]?.message,
      "ChatGPT is signed out; paste a fresh cookie or use account sign-in"
    );
    assert.equal((await getProviderConnections({ provider })).length, 1);
    assert.equal(open.mock.callCount(), 2);
  }
);
