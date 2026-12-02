import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import "../_setup/isolateDataDir.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  codexPickerReadError,
  signInWebAccountPage,
  WebAccountLoginError,
} from "../../open-sse/utils/webAccountLogin.ts";
import { webAccountTotp } from "../../open-sse/utils/webAccountTotp.ts";

const { chromium } = await loadPatchright();
const executablePath = [process.env.CHATGPT_WEB_CODEX_CHROME_PATH, chromium.executablePath()].find(
  (path): path is string => Boolean(path && existsSync(path))
);
const seed = "GEZDGNBVGY3TQOJQ";
const credential = `login:{"account":"chatgpt-fixture@example.test","password":"fixture-password","totpSeed":"${seed}"}`;
const chatgpt = "https://chatgpt.com";
const auth = "https://auth.openai.com";
const form = (body: string, next: string) => `<!doctype html><form action="${next}">${body}
  <button type="submit">Continue</button></form>`;

test(
  "ChatGPT account sign-in fills the email on chatgpt.com and prefers the password path",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const submitted: Record<string, string> = {};
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      for (const [key, value] of url.searchParams) submitted[key] = value;
      const html = (body: string) => route.fulfill({ contentType: "text/html", body });
      if (url.origin === chatgpt && url.pathname === "/auth/login") {
        return html(`<!doctype html><h1>Log in or sign up</h1>
          <button type="button">Continue with Google</button>
          ${form('<input type="email" name="email" autocomplete="email">', `${auth}/email-verification`)}`);
      }
      if (url.origin === chatgpt && url.pathname === "/api/auth/callback/openai") {
        // Patchright does not follow fulfilled redirects on navigations; redirect in-page instead.
        return html(`<!doctype html><script>
          document.cookie = "__Secure-next-auth.session-token=fixture; path=/; Secure";
          location.replace("/");
        </script>`);
      }
      if (url.origin === chatgpt) {
        return html('<!doctype html><div id="prompt-textarea" contenteditable="true"></div>');
      }
      if (url.origin === auth && url.pathname === "/email-verification") {
        return html(`<!doctype html><h1>Check your inbox</h1><input name="code">
          <button type="button" onclick="location.href='/log-in/password'">Continue with password</button>`);
      }
      if (url.origin === auth && url.pathname === "/log-in/password") {
        return html(form('<input type="password" name="password">', "/mfa-challenge"));
      }
      if (url.origin === auth && url.pathname === "/mfa-challenge") {
        return html(`<!doctype html><p>Enter the code from your authenticator app</p>
          ${form('<input name="code" autocomplete="one-time-code">', "/done")}`);
      }
      if (url.origin === auth && url.pathname === "/done") {
        return html(`<!doctype html><script>
          location.replace("${chatgpt}/api/auth/callback/openai");
        </script>`);
      }
      return route.abort();
    });
    const page = await context.newPage();
    await signInWebAccountPage(page, "chatgpt-web-codex", credential);
    assert.equal(submitted.email, "chatgpt-fixture@example.test");
    assert.equal(submitted.password, "fixture-password");
    assert.ok(
      [webAccountTotp(seed), webAccountTotp(seed, Date.now() - 30_000)].includes(submitted.code)
    );
    assert.equal(new URL(page.url()).origin, chatgpt);
  }
);

async function mfaFixture(t: test.TestContext, mfaHtml: string) {
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ contentType: "text/html", body });
    if (url.origin === chatgpt && url.pathname === "/auth/login") {
      return html(form('<input type="email" name="email">', `${auth}/log-in/password`));
    }
    if (url.origin === chatgpt && url.pathname === "/api/auth/callback/openai") {
      return html(`<!doctype html><script>
        document.cookie = "__Secure-next-auth.session-token=fixture; path=/; Secure";
        location.replace("/");
      </script>`);
    }
    if (url.origin === chatgpt) {
      return html('<!doctype html><div id="prompt-textarea" contenteditable="true"></div>');
    }
    if (url.origin === auth && url.pathname === "/log-in/password") {
      return html(form('<input type="password" name="password">', "/mfa-challenge"));
    }
    if (url.origin === auth && url.pathname === "/mfa-challenge") return html(mfaHtml);
    return route.abort();
  });
  return context.newPage();
}

const mfaPage = (onSubmit: string) => `<!doctype html><h1>Check your authenticator app</h1>
  <form onsubmit="event.preventDefault(); this.querySelector('button').disabled = true; ${onSubmit.replaceAll('"', "&quot;")}">
  <input name="code" autocomplete="one-time-code"><button type="submit">Continue</button></form>`;

test(
  "ChatGPT account sign-in waits while the authenticator code is being verified",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const page = await mfaFixture(
      t,
      mfaPage(`setTimeout(() => location.replace("${chatgpt}/api/auth/callback/openai"), 4000);`)
    );
    await signInWebAccountPage(page, "chatgpt-web-codex", credential);
    assert.equal(new URL(page.url()).origin, chatgpt);
  }
);

test(
  "ChatGPT account sign-in reports a rejected authenticator code",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const page = await mfaFixture(
      t,
      mfaPage(`document.body.insertAdjacentHTML("beforeend", "<p>Incorrect code</p>");`)
    );
    await assert.rejects(signInWebAccountPage(page, "chatgpt-web-codex", credential), {
      message: /rejected the authenticator code/,
    });
  }
);

test(
  "ChatGPT account sign-in reports a rejected password",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const html = (body: string) => route.fulfill({ contentType: "text/html", body });
      if (url.origin === chatgpt && url.pathname === "/auth/login") {
        return html(form('<input type="email" name="email">', `${auth}/log-in/password`));
      }
      if (url.origin === auth && url.pathname === "/log-in/password") {
        return html(`<!doctype html><form onsubmit="event.preventDefault();
          document.body.insertAdjacentHTML('beforeend', '<p>Incorrect email address or password</p>')">
          <input type="password" name="password"><button type="submit">Continue</button></form>`);
      }
      return route.abort();
    });
    const page = await context.newPage();
    await assert.rejects(signInWebAccountPage(page, "chatgpt-web-codex", credential), {
      message: /rejected the account password/,
    });
  }
);

async function refusedEmailFixture(t: test.TestContext, refusals: number) {
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let loads = 0;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ contentType: "text/html", body });
    if (url.origin === chatgpt && url.pathname === "/auth/login") {
      loads += 1;
      if (loads <= refusals) {
        // ChatGPT keeps the email page and shows a generic refusal under the heading.
        return html(`<!doctype html><h1>Log in or sign up</h1>
          <form onsubmit="event.preventDefault(); document.querySelector('h1').insertAdjacentHTML('afterend', '<p>We couldn\\x27t sign you in. Please try again</p>');">
          <input type="email" name="email"><button type="submit">Continue</button></form>`);
      }
      return html(form('<input type="email" name="email">', `${chatgpt}/api/auth/callback/openai`));
    }
    if (url.origin === chatgpt && url.pathname === "/api/auth/callback/openai") {
      return html(`<!doctype html><script>
        document.cookie = "__Secure-next-auth.session-token=fixture; path=/; Secure";
        location.replace("/");
      </script>`);
    }
    if (url.origin === chatgpt) {
      return html('<!doctype html><div id="prompt-textarea" contenteditable="true"></div>');
    }
    return route.abort();
  });
  return { page: await context.newPage(), loads: () => loads };
}

test(
  "ChatGPT account sign-in retries once after ChatGPT refuses the email step",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const { page, loads } = await refusedEmailFixture(t, 1);
    await signInWebAccountPage(page, "chatgpt-web-codex", credential);
    assert.equal(loads(), 2);
    assert.equal(new URL(page.url()).origin, chatgpt);
  }
);

test(
  "ChatGPT account sign-in reports a repeated refusal of the email step",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    const { page } = await refusedEmailFixture(t, 99);
    const started = Date.now();
    await assert.rejects(signInWebAccountPage(page, "chatgpt-web-codex", credential), {
      message: /ChatGPT refused the sign-in/,
    });
    assert.ok(Date.now() - started < 30_000);
  }
);

test("a Codex picker read failure after sign-in surfaces its cause without expiring the session", () => {
  const error = codexPickerReadError(
    new Error(
      "ChatGPT did not move the Codex effort control to the requested value (from 2 to 1 of 1-3)."
    )
  );
  assert.ok(error instanceof WebAccountLoginError);
  assert.equal(error.reason, "picker_unavailable");
  assert.match(error.message, /^Signed in, but the ChatGPT Codex model picker could not be read: /);
  assert.match(error.message, /from 2 to 1 of 1-3/);
});

test(
  "ChatGPT account sign-in dismisses or ignores non-blocking Review payment method prompts without clicking billing controls",
  { skip: !executablePath && "Patchright Chromium is unavailable", timeout: 60_000 },
  async (t) => {
    for (const scenario of [
      "dismissible-dialog",
      "persistent-with-composer",
      "escape-dismissible-alertdialog",
      "persistent-without-composer",
    ] as const) {
      await t.test(scenario, async () => {
        const browser = await chromium.launch({ executablePath, headless: true });
        try {
          const context = await browser.newContext();
          let billingClicks = 0;
          await context.exposeFunction("recordBillingClick", () => {
            billingClicks += 1;
          });
          await context.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            const html = (body: string) => route.fulfill({ contentType: "text/html", body });
            if (url.origin === chatgpt && url.pathname === "/auth/login") {
              return html(form('<input type="email" name="email">', `${auth}/log-in/password`));
            }
            if (url.origin === chatgpt && url.pathname === "/api/auth/callback/openai") {
              return html(`<!doctype html><script>
                document.cookie = "__Secure-next-auth.session-token=fixture; path=/; Secure";
                location.replace("/");
              </script>`);
            }
            if (url.origin === chatgpt) {
              const body =
                scenario === "dismissible-dialog"
                  ? `<dialog open>
                      <h2>Review payment method</h2>
                      <button onclick="window.recordBillingClick()">Pay now</button>
                      <button onclick="window.recordBillingClick()">Add new</button>
                      <button onclick="this.closest('dialog').close(); document.querySelector('#prompt-textarea').hidden = false;">Close dialog</button>
                    </dialog>
                    <div id="prompt-textarea" contenteditable="true" hidden></div>`
                  : scenario === "persistent-with-composer"
                    ? `<dialog open>
                        <h2>Review payment method</h2>
                        <button onclick="window.recordBillingClick()">Pay now</button>
                        <button onclick="window.recordBillingClick()">Add new</button>
                      </dialog>
                      <div id="prompt-textarea" contenteditable="true"></div>`
                    : scenario === "escape-dismissible-alertdialog"
                      ? `<div role="alertdialog">
                          <h1>Review your payment method</h1>
                          <button onclick="window.recordBillingClick()">Pay now</button>
                        </div>
                        <div id="prompt-textarea" contenteditable="true" hidden></div>
                        <script>
                          document.addEventListener("keydown", (event) => {
                            if (event.key === "Escape") {
                              document.querySelector('[role="alertdialog"]').hidden = true;
                              document.querySelector("#prompt-textarea").hidden = false;
                            }
                          });
                        </script>`
                      : `<dialog open>
                          <h2>Review payment method</h2>
                          <button onclick="window.recordBillingClick()">Pay now</button>
                          <button onclick="window.recordBillingClick()">Add new</button>
                        </dialog>`;
              return html(`<!doctype html>${body}`);
            }
            if (url.origin === auth && url.pathname === "/log-in/password") {
              return html(form('<input type="password" name="password">', "/done"));
            }
            if (url.origin === auth && url.pathname === "/done") {
              return html(`<!doctype html><script>
                location.replace("${chatgpt}/api/auth/callback/openai");
              </script>`);
            }
            return route.abort();
          });
          const page = await context.newPage();
          const started = Date.now();
          await signInWebAccountPage(
            page,
            "chatgpt-web-codex",
            credential,
            AbortSignal.timeout(15_000)
          );
          assert.ok(
            Date.now() - started < 10_000,
            "non-blocking payment prompt should finish fast"
          );
          assert.equal(new URL(page.url()).origin, chatgpt);
          assert.equal(billingClicks, 0, "must never click any billing buttons during sign-in");
        } finally {
          await browser.close();
        }
      });
    }
  }
);
