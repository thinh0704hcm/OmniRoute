import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";

import "../_setup/isolateDataDir.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  GeminiWebExecutor,
  readGeminiBrowserCookies,
} from "../../open-sse/executors/gemini-web.ts";
import {
  borrowWebAccount,
  probeWebAccountLogin,
  signInWebAccountPage,
  stopWebAccountSessions,
  withWebAccountPage,
} from "../../open-sse/utils/webAccountLogin.ts";

const { chromium } = await loadPatchright();
const executablePath = [process.env.CHATGPT_WEB_CODEX_CHROME_PATH, chromium.executablePath()].find(
  (path): path is string => Boolean(path && existsSync(path))
);
const provider = "gemini-web-task";
const credential = 'login:{"account":"phone-fixture@example.test","password":"fixture-password"}';
const withSeed = credential.replace(/}$/, ',"totpSeed":"GEZDGNBVGY3TQOJQ"}');
const google = "https://accounts.google.com";
const gemini = "https://gemini.google.com";
const app = `<!doctype html><div class="ql-editor" contenteditable="true"></div>
  <button class="gem-segmented-button" aria-pressed="true">Task</button>`;
const passwordPage = `<!doctype html><input type="email"><input type="password" hidden>
  <button>Continue</button><script>
  const email = document.querySelector('input[type=email]');
  document.querySelector('button').onclick = () => {
    if (email.hidden) location.href = '/v3/signin/challenge/dp';
    else {email.hidden = true; document.querySelector('input[type=password]').hidden = false;}
  };</script>`;
const phonePage = `<!doctype html><h1>Check your phone</h1>
  <p>Tap Yes on the Google prompt, then tap the number shown here on your phone.</p>
  <strong style="display:block">42</strong>
  <button onclick="window.unexpected()">Resend</button>
  <button onclick="window.unexpected()">Try another way</button>`;

test(
  "phone approval shows the match number, waits for approval, then restores and persists rotation on disk",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    process.env.STORAGE_ENCRYPTION_KEY = "fixture-only-at-rest-encryption";
    process.env.DISPLAY = ":fixture";
    t.after(stopWebAccountSessions);
    const launch = chromium.launch.bind(chromium);
    let loginNavigations = 0;
    let alternateActions = 0;
    let expired = false;
    const opened = t.mock.method(chromium, "launch", async () => {
      const browser = await launch({ executablePath, headless: true });
      const create = browser.newContext.bind(browser);
      t.mock.method(browser, "newContext", async (options) => {
        const context = await create(options);
        await context.exposeFunction("unexpected", () => alternateActions++);
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin === google) {
            if (url.pathname === "/ServiceLogin") loginNavigations++;
            return route.fulfill({
              contentType: "text/html",
              body: url.pathname.endsWith("/dp") ? phonePage : passwordPage,
            });
          }
          if (url.origin === gemini) {
            return route.fulfill({
              contentType: "text/html",
              body: expired ? `<a href="${google}/ServiceLogin">Sign in</a>` : app,
            });
          }
          return route.abort();
        });
        // Simulate Google's asynchronous approval on the already open page.
        context.on("page", (page) => {
          page.on("framenavigated", () => {
            if (!page.url().endsWith("/dp")) return;
            setTimeout(() => {
              void context
                .addCookies([{ name: "__Secure-1PSID", value: "fixture-old-cookie", url: gemini }])
                .then(() => page.goto(`${gemini}/app`))
                .catch(() => {});
            }, 800);
          });
        });
        return context;
      });
      return browser;
    });
    await assert.rejects(borrowWebAccount(provider, "saved", credential), /sign in/i);
    await assert.rejects(
      withWebAccountPage(provider, "saved", withSeed, {}, async () => assert.fail("opened a page")),
      /sign in/i
    );
    assert.equal(opened.mock.callCount(), 0);

    const matches: Array<string | undefined> = [];
    let competing: Promise<void> | undefined;
    await probeWebAccountLogin(provider, credential, {
      allowPhoneApproval: true,
      onPhoneApproval: (number) => {
        matches.push(number);
        competing = assert.rejects(
          probeWebAccountLogin(provider, credential, { allowPhoneApproval: true }, "another-row"),
          /already in progress/i
        );
      },
    });
    assert.ok(competing);
    await competing;
    assert.deepEqual(matches, ["42"]);
    assert.equal(loginNavigations, 1);
    assert.equal(alternateActions, 0);
    const directory = join(process.env.DATA_DIR!, "web-account-sessions");
    const [file] = readdirSync(directory);
    const ciphertext = readFileSync(join(directory, file), "utf8");
    assert.match(ciphertext, /^enc:v1:/);
    assert.doesNotMatch(ciphertext, /fixture-old-cookie|fixture-password|example\.test/);

    await stopWebAccountSessions();
    await withWebAccountPage(provider, "saved", credential, {}, async (page) => {
      assert.equal(
        (await page.context().cookies(gemini)).find(({ name }) => name === "__Secure-1PSID")?.value,
        "fixture-old-cookie"
      );
      await page
        .context()
        .addCookies([{ name: "__Secure-1PSID", value: "fixture-new-cookie", url: gemini }]);
    });
    await stopWebAccountSessions();
    await withWebAccountPage(provider, "saved", credential, {}, async (page) => {
      assert.equal(
        (await page.context().cookies(gemini)).find(({ name }) => name === "__Secure-1PSID")?.value,
        "fixture-new-cookie"
      );
    });
    expired = true;
    await stopWebAccountSessions();
    await assert.rejects(
      probeWebAccountLogin(provider, credential, { allowPhoneApproval: true }),
      /expired|sign in again/i
    );
    assert.equal(existsSync(join(directory, file)), false);
    assert.equal(loginNavigations, 1);
  }
);

test(
  "Google phone flow stops on denial, timeout, abort, unknown challenge and wrong origin",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    for (const scenario of [
      "denied",
      "expired",
      "timed out",
      "aborted",
      "unsupported",
      "wrong origin",
      "insecure",
      "CAPTCHA",
    ])
      await t.test(scenario, async () => {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          const abort = new AbortController();
          const realNow = Date.now.bind(Date);
          let clockOffset = 0;
          const clock = t.mock.method(Date, "now", () => realNow() + clockOffset);
          try {
            await context.route("**/*", (route) => {
              const url = new URL(route.request().url());
              if (url.origin === "https://wrong.example.test") {
                return route.fulfill({ contentType: "text/html", body: phonePage });
              }
              if (url.pathname === "/ServiceLogin") {
                return route.fulfill({
                  contentType: "text/html",
                  body:
                    scenario === "wrong origin"
                      ? passwordPage.replace(
                          "/v3/signin/challenge/dp",
                          "https://wrong.example.test/challenge/dp"
                        )
                      : passwordPage,
                });
              }
              const body =
                scenario === "denied"
                  ? "<h1>Sign-in request denied</h1>"
                  : scenario === "expired"
                    ? "<h1>Sign-in request expired</h1>"
                    : scenario === "unsupported"
                      ? "<h1>Verify it's you</h1>"
                      : scenario === "insecure"
                        ? "<h1>This browser or app may not be secure</h1>"
                        : scenario === "CAPTCHA"
                          ? "<h1>Verify you’re human</h1>"
                          : phonePage;
              return route.fulfill({ contentType: "text/html; charset=utf-8", body });
            });
            const matches: Array<string | undefined> = [];
            await assert.rejects(
              signInWebAccountPage(page as Page, provider, withSeed, abort.signal, {
                allowPhoneApproval: true,
                onPhoneApproval: (number) => {
                  matches.push(number);
                  if (scenario === "timed out") clockOffset = 181_000;
                  if (scenario === "aborted") abort.abort();
                },
              }),
              (error: Error) => {
                assert.doesNotMatch(error.message, /fixture-password|example\.test|\b42\b/);
                assert.match(
                  error.message,
                  scenario === "wrong origin"
                    ? /unsupported sign-in page/i
                    : new RegExp(scenario, "i")
                );
                return true;
              }
            );
            assert.deepEqual(matches, ["timed out", "aborted"].includes(scenario) ? ["42"] : []);
          } finally {
            clock.mock.restore();
          }
        } finally {
          await context.close();
        }
      });
  }
);

test("Gemini Task rejects account-shaped cookie input before launching a browser", async (t) => {
  const value = credential.slice("login:".length);
  const launch = t.mock.method(chromium, "launch", async () => {
    throw new Error("Unexpected browser launch");
  });
  assert.deepEqual(readGeminiBrowserCookies({ apiKey: value }, { allowBare: true }), []);
  const executor = new GeminiWebExecutor({ taskMode: true });
  const result = await executor.execute({
    model: "gemini-4-neon",
    body: { messages: [{ role: "user", content: "fixture" }] },
    credentials: { apiKey: value },
    stream: false,
  });
  const response = result instanceof Response ? result : result.response;
  assert.equal(response.status, 400);
  assert.doesNotMatch(await response.text(), /example\.test|fixture-password/);
  assert.equal(launch.mock.callCount(), 0);
});

test("automatic TOTP sign-in backs off after one failed attempt", async (t) => {
  const totpCredential = withSeed.replace("phone-fixture", "backoff-fixture");
  const display = process.env.DISPLAY;
  process.env.DISPLAY = ":fixture";
  t.after(() => {
    if (display === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = display;
  });
  const launch = t.mock.method(chromium, "launch", async () => {
    throw new Error("fixture browser unavailable");
  });
  await assert.rejects(borrowWebAccount(provider, "a", totpCredential));
  await assert.rejects(borrowWebAccount(provider, "b", totpCredential), /recently failed/i);
  assert.equal(launch.mock.callCount(), 1);
});

test(
  "ChatGPT reports email code, Google SSO, and push approval without using another factor",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 40_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    for (const [scenario, expected] of [
      ["email", /email verification code/i],
      ["sso", /Google SSO/i],
      ["push", /push approval/i],
    ] as const) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        let alternativeClicks = 0;
        await context.exposeFunction("alternative", () => alternativeClicks++);
        await context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin === "https://chatgpt.com") {
            return route.fulfill({
              contentType: "text/html",
              body: '<a href="https://auth.openai.com/login">Log in</a>',
            });
          }
          if (url.origin !== "https://auth.openai.com") return route.abort();
          const body =
            scenario === "email"
              ? '<h1>Check your inbox</h1><input autocomplete="one-time-code">'
              : scenario === "sso"
                ? '<button onclick="window.alternative()">Continue with Google</button>'
                : url.pathname.endsWith("/push")
                  ? '<h1>Check your device</h1><button onclick="window.alternative()">Resend</button>'
                  : passwordPage.replace("/v3/signin/challenge/dp", "/push");
          return route.fulfill({ contentType: "text/html", body });
        });
        await assert.rejects(signInWebAccountPage(page, "chatgpt-web-codex", withSeed), expected);
        assert.equal(alternativeClicks, 0);
      } finally {
        await context.close();
      }
    }
  }
);

test(
  "Google phone approval supports Pixel/Gmail app challenges and SetSID transit redirects",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 30_000 },
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext();
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === google) {
          if (url.pathname === "/ServiceLogin") {
            return route.fulfill({
              contentType: "text/html",
              body: passwordPage.replace("/v3/signin/challenge/dp", "/v3/signin/challenge/az"),
            });
          }
          if (url.pathname.endsWith("/az")) {
            return route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><h1>Check your Pixel 8</h1>
                <p>Open the Gmail app and tap Yes, then tap 73</p>`,
            });
          }
        }
        if (url.origin === "https://accounts.youtube.com") {
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><script>
              setTimeout(() => location.replace("${gemini}/app"), 300);
            </script>`,
          });
        }
        if (url.origin === gemini) {
          return route.fulfill({ contentType: "text/html", body: app });
        }
        return route.abort();
      });
      context.on("page", (page) => {
        page.on("framenavigated", () => {
          if (!page.url().endsWith("/az")) return;
          setTimeout(() => {
            void context
              .addCookies([{ name: "__Secure-1PSID", value: "fixture-cookie", url: gemini }])
              .then(() => page.goto("https://accounts.youtube.com/accounts/SetSID?continue=gemini"))
              .catch(() => {});
          }, 400);
        });
      });
      const page = await context.newPage();
      const matches: Array<string | undefined> = [];
      await signInWebAccountPage(page, provider, withSeed, AbortSignal.timeout(15_000), {
        allowPhoneApproval: true,
        onPhoneApproval: (number) => matches.push(number),
      });
      assert.deepEqual(matches, ["73"]);
      assert.equal(new URL(page.url()).origin, gemini);
    } finally {
      await browser.close();
    }
  }
);

test(
  'Google sign-in matches identifier input with autocomplete="username webauthn" after slow page hydration',
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 30_000 },
  async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const context = await browser.newContext();
      let submittedEmail = "";
      let submittedPassword = "";
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === google && url.pathname === "/ServiceLogin") {
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html>
              <div id="mount">Loading</div>
              <script>
                // Delay hydration >2.5s while submittedAt is still unset from initial load.
                setTimeout(() => {
                  document.getElementById("mount").innerHTML = \`
                    <form id="f">
                      <input type="text" name="identifier" autocomplete="username webauthn" aria-label="Email or phone">
                      <button type="button" id="next">Next</button>
                    </form>\`;
                  document.getElementById("next").onclick = () => {
                    const email = document.querySelector('input[name="identifier"]').value;
                    location.href = "/v3/signin/challenge/pwd?email=" + encodeURIComponent(email);
                  };
                }, 2600);
              </script>`,
          });
        }
        if (url.origin === google && url.pathname === "/v3/signin/challenge/pwd") {
          submittedEmail = url.searchParams.get("email") || "";
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html>
              <input type="password" name="Passwd" autocomplete="current-password">
              <button type="button" id="next">Next</button>
              <script>
                document.getElementById("next").onclick = () => {
                  const pw = document.querySelector('input[name="Passwd"]').value;
                  location.href = "/v3/signin/challenge/totp?pw=" + encodeURIComponent(pw);
                };
              </script>`,
          });
        }
        if (url.origin === google && url.pathname === "/v3/signin/challenge/totp") {
          submittedPassword = url.searchParams.get("pw") || "";
          return route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><p>Enter a verification code from your authenticator app</p>
              <input type="tel" name="totpPin" autocomplete="one-time-code webauthn">
              <button type="button" id="verify">Next</button>
              <script>
                document.getElementById("verify").onclick = () => {
                  location.href = "${gemini}/app";
                };
              </script>`,
          });
        }
        if (url.origin === gemini) {
          await context.addCookies([
            { name: "__Secure-1PSID", value: "fixture-cookie", url: gemini },
          ]);
          return route.fulfill({ contentType: "text/html", body: app });
        }
        return route.abort();
      });
      const page = await context.newPage();
      await signInWebAccountPage(page, provider, withSeed, AbortSignal.timeout(20_000));
      assert.equal(submittedEmail, "phone-fixture@example.test");
      assert.equal(submittedPassword, "fixture-password");
      assert.equal(new URL(page.url()).origin, gemini);
    } finally {
      await browser.close();
    }
  }
);
