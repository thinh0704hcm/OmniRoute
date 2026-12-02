import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Browser } from "playwright-core";

import "../_setup/isolateDataDir.ts";
import { GeminiWebExecutor } from "../../open-sse/executors/gemini-web.ts";
import { getGeminiWebTaskUsage } from "../../open-sse/services/usage/geminiWebTask.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  probeWebAccountLogin,
  stopWebAccountSessions,
} from "../../open-sse/utils/webAccountLogin.ts";
import { resetGeminiBrowserLeaseForTests } from "../../open-sse/executors/gemini-web/browserLease.ts";
import { validateProviderApiKey } from "../../src/lib/providers/validation.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";

const { chromium } = await loadPatchright();
const installed = existsSync(chromium.executablePath());
test.after(() => resetDbInstance());

const loginPage = `<!doctype html>
  <input type="email" autocomplete="username"/>
  <input type="password" hidden/>
  <input name="totpPin" hidden/>
  <button>Continue</button>
  <script>
    let step = 0;
    const fields = document.querySelectorAll("input");
    document.querySelector("button").onclick = async () => {
      if (step === 2) {
        await window.recordLogin(Array.from(fields, (field) => field.value));
        location.href = "https://gemini.google.com/app";
        return;
      }
      fields[step++].hidden = true;
      fields[step].hidden = false;
    };
  </script>`;

const html = `<!doctype html>
  <button class="gem-segmented-button" aria-pressed="false">Task</button>
  <button data-test-id="bard-mode-menu-button">Pro</button>
  <div role="menuitemradio" data-test-id="bard-mode-option-pro" aria-checked="true"><span>Pro</span><span>3.1 Pro</span></div>
  <div class="ql-editor" contenteditable="true"></div>
  <button id="settings">Settings</button>
  <button id="usage" hidden>Usage limits</button>
  <dialog>
    <h1>Usage limits</h1><div>Google AI Plus</div>
    <div>5-hour usage</div><div>60% left</div><div>Weekly limit</div><div>25% used</div>
  </dialog>
  <section id="replies"></section>
  <script>
    const replies = document.getElementById("replies");
    const task = document.querySelector(".gem-segmented-button");
    task.onclick = () => task.setAttribute("aria-pressed", "true");
    const usage = document.getElementById("usage");
    document.getElementById("settings").onclick = () => { usage.hidden = false; };
    usage.onclick = () => document.querySelector("dialog").showModal();
    const input = document.querySelector(".ql-editor");
    const resumed = location.pathname.startsWith("/app/");
    if (resumed) replies.innerHTML = "<model-response><message-content>Old answer</message-content></model-response>";
    input.onkeydown = (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      const prompt = input.textContent;
      const marker = /fixture-[a-z0-9]+/.exec(prompt)?.[0];
      if (!resumed) history.pushState({}, "", "/app/" + marker);
      window.recordPrompt(marker, prompt, resumed);
      const reply = document.createElement("model-response");
      reply.innerHTML = '<message-content></message-content><button data-test-id="stop-button">Stop</button>';
      const message = reply.querySelector("message-content");
      const stop = reply.querySelector("button");
      replies.append(reply);
      message.textContent = "Captured text for " + marker + " is";
      setTimeout(() => { message.textContent += " still being rendered"; }, 450);
      const complete = setTimeout(() => {
        message.textContent = "Captured text for " + marker + " is still being rendered. Final.";
        stop.remove();
        const copy = document.createElement("button");
        copy.setAttribute("data-test-id", "copy-response-button");
        copy.textContent = "Copy";
        reply.append(copy);
      }, 1700);
      stop.onclick = () => { clearTimeout(complete); window.recordStop(marker); stop.remove(); };
    };
  </script>`;

test(
  "Managed Gemini Task shares one signed-in Patchright browser for validation, five chats, cancellation, and quota",
  {
    skip: !installed && "Patchright Chromium is required for the browser fixture",
    timeout: 45_000,
  },
  async (t) => {
    const browser: Browser = await chromium.launch({ channel: "chromium", headless: true });
    const prompts: Array<{ marker: string; prompt: string; resumed: boolean }> = [];
    const submitted: string[][] = [];
    const stopped = Promise.withResolvers<string>();
    const realContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (options) => {
      const context = await realContext(options);
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === "https://accounts.google.com") {
          return route.fulfill({ contentType: "text/html", body: loginPage });
        }
        if (url.origin !== "https://gemini.google.com") return route.abort();
        if (url.pathname === "/usage")
          return route.fulfill({
            status: 404,
            contentType: "text/html",
            body: "<h1>Not found</h1>",
          });
        return route.fulfill({ contentType: "text/html", body: html });
      });
      await context.exposeBinding("recordLogin", async (_source, fields: string[]) => {
        submitted.push(fields);
        await context.addCookies([
          {
            name: "__Secure-1PSID",
            value: "fixture",
            domain: ".google.com",
            path: "/",
            secure: true,
          },
        ]);
      });
      await context.exposeBinding("recordPrompt", (_source, marker, prompt, resumed) => {
        prompts.push({ marker, prompt, resumed });
      });
      await context.exposeBinding("recordStop", (_source, marker) => stopped.resolve(marker));
      return context;
    });
    const launch = t.mock.method(chromium, "launch", async () => browser);
    const oldDisplay = process.env.DISPLAY;
    process.env.DISPLAY = ":fixture";
    t.after(async () => {
      if (oldDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = oldDisplay;
      await stopWebAccountSessions();
      await browser.close().catch(() => {});
    });
    const executor = new GeminiWebExecutor({ taskMode: true });
    const credentials = {
      apiKey: `login:${JSON.stringify({
        account: "fixture@example.test",
        password: "fixture-only",
        totpSeed: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      })}`,
      connectionId: "fixture-account",
    };
    await probeWebAccountLogin("gemini-web-task", credentials.apiKey, {}, credentials.connectionId);
    const run = async (chat: string, messages: Array<{ role: string; content: string }>) => {
      const result = await executor.execute({
        model: "gemini-3.1-pro",
        stream: true,
        body: { messages },
        credentials,
        conversationId: chat,
        signal: AbortSignal.timeout(20_000),
      });
      const response = result instanceof Response ? result : result.response;
      assert.equal(response.status, 200);
      return response;
    };
    const conversation = (marker: string) => [
      { role: "user", content: `Initial question for ${marker}` },
    ];
    const markers = Array.from({ length: 5 }, (_, index) => `fixture-${index}`);
    const starts = await Promise.all(
      markers.map(async (marker) => {
        const response = await run(marker, conversation(marker));
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let wire = decoder.decode((await reader.read()).value);
        assert.match(wire, /Captured text/);
        assert.doesNotMatch(wire, /finish_reason":"stop/);
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          wire += decoder.decode(part.value);
        }
        assert.match(wire, /data: \[DONE\]/);
        const text = wire
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)).choices[0]?.delta.content || "")
          .join("");
        assert.equal(text, `Captured text for ${marker} is still being rendered. Final.`);
        return text;
      })
    );
    await Promise.all(
      markers.map(async (marker, index) => {
        const response = await run(marker, [
          ...conversation(marker),
          { role: "assistant", content: starts[index] },
          { role: "user", content: `Follow-up for ${marker}` },
        ]);
        assert.match(await response.text(), /data: \[DONE\]/);
      })
    );
    assert.deepEqual(
      prompts
        .filter((entry) => entry.resumed)
        .map((entry) => entry.prompt)
        .sort(),
      markers.map((marker) => `Follow-up for ${marker}`)
    );
    assert.equal(launch.mock.callCount(), 1);

    const cancelled = await run("fixture-cancel", conversation("fixture-cancel"));
    await cancelled.body!.cancel();
    assert.equal(await stopped.promise, "fixture-cancel");

    const usage = await getGeminiWebTaskUsage({ ...credentials, id: credentials.connectionId });
    assert.equal(usage.plan, "Google AI Plus");
    assert.equal(usage.quotas?.five_hour.remainingPercentage, 60);
    assert.equal(usage.quotas?.weekly.remainingPercentage, 75);
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].slice(0, 2), ["fixture@example.test", "fixture-only"]);
    assert.match(submitted[0][2], /^\d{6}$/);
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(browser.contexts()[0].pages().length, 0);
    await stopWebAccountSessions();
    assert.equal(browser.isConnected(), false);
  }
);

test(
  "Gemini Task connection test verifies Task Mode and rejects a signed-out page",
  {
    skip: !installed && "Patchright Chromium is required for the browser fixture",
    timeout: 55_000,
  },
  async (t) => {
    const browser: Browser = await chromium.launch({ channel: "chromium", headless: true });
    t.after(async () => {
      await resetGeminiBrowserLeaseForTests();
      await browser.close().catch(() => {});
    });
    const signIn = '<a href="https://accounts.google.com/v3/signin/identifier">Sign in</a>';
    let surface = `${html}<div hidden>${signIn}</div>`;
    let directSurface: string | undefined;
    const visitedPaths: string[] = [];
    const openContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (options) => {
      const context = await openContext(options);
      await context.route("https://gemini.google.com/**", async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        visitedPaths.push(pathname);
        assert.match((await route.request().headerValue("cookie")) ?? "", /__Secure-1PSID=fixture/);
        if (pathname === "/usage") {
          return directSurface === undefined
            ? route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not found</h1>" })
            : route.fulfill({ contentType: "text/html", body: directSurface });
        }
        assert.equal(pathname, "/app");
        return route.fulfill({
          contentType: "text/html",
          body: surface,
        });
      });
      return context;
    });
    t.mock.method(chromium, "launch", async () => browser);
    const fixture = {
      provider: "gemini-web-task",
      providerSpecificData: { cookie: "__Secure-1PSID=fixture" },
    };
    const verified = await validateProviderApiKey(fixture);
    assert.equal(verified.valid, true, verified.error);
    surface = `${html}${signIn}`;
    const rejected = await validateProviderApiKey(fixture);
    assert.equal(rejected.valid, false);
    assert.equal("statusCode" in rejected ? rejected.statusCode : undefined, 401, rejected.error);
    assert.match(rejected.error ?? "", /session expired/i);

    // Quota uses the same cookie, including when the sign-in page retains its Settings button.
    const signedOutUsage = await getGeminiWebTaskUsage(fixture);
    assert.ok("message" in signedOutUsage);
    assert.match(signedOutUsage.message ?? "", /session expired/i);
    surface = "<!doctype html><main>Gemini</main>";
    const missingSettings = await getGeminiWebTaskUsage(fixture);
    assert.ok("message" in missingSettings);
    assert.match(missingSettings.message ?? "", /could not open Settings/i);
    surface = "<!doctype html><button aria-haspopup='menu'>Settings</button>";
    const missingUsage = await getGeminiWebTaskUsage(fixture);
    assert.ok("message" in missingUsage);
    assert.match(missingUsage.message ?? "", /could not open Usage Limits from Settings/i);

    surface = `<!doctype html>
      <button id="settings" aria-haspopup="menu">Settings &amp; help</button>
      <div id="settings-menu" role="menu" hidden>
        <button id="settings-page-link" role="menuitem">Settings</button>
      </div>
      <main id="settings-page" hidden>
        <h1>Settings</h1>
        <button id="limits-tab" role="tab">Usage</button>
        <section id="limits" hidden>
          <h2>Usage</h2>
          <div>Google AI Plus</div>
          <div>Weekly limit</div><div>75% left</div>
        </section>
      </main>
      <script>
        const show = (id) => { document.getElementById(id).hidden = false; };
        document.getElementById("settings").onclick = () => show("settings-menu");
        document.getElementById("settings-page-link").onclick = () => show("settings-page");
        document.getElementById("limits-tab").onclick = () => show("limits");
      </script>`;
    const nestedUsage = await getGeminiWebTaskUsage(fixture);
    assert.ok("quotas" in nestedUsage, JSON.stringify(nestedUsage));
    assert.equal(nestedUsage.quotas.weekly.remainingPercentage, 75);

    surface = html.replaceAll("Usage limits", "Usage");
    const directUsage = await getGeminiWebTaskUsage(fixture);
    assert.ok("quotas" in directUsage, JSON.stringify(directUsage));
    assert.equal(directUsage.quotas.weekly.remainingPercentage, 75);

    directSurface = `<!doctype html><main>
      <h1>Usage</h1><div>Google AI Plus</div>
      <div>Weekly limit</div><div>42% left</div>
    </main>`;
    const before = visitedPaths.length;
    const directPage = await getGeminiWebTaskUsage(fixture);
    assert.ok("quotas" in directPage, JSON.stringify(directPage));
    assert.equal(directPage.quotas.weekly.remainingPercentage, 42);
    assert.deepEqual(visitedPaths.slice(before), ["/usage"]);
  }
);

test(
  "Gemini Task returns a JSON 401 when the signed-out page has no composer",
  {
    skip: !installed && "Patchright Chromium is required for the browser fixture",
    timeout: 30_000,
  },
  async (t) => {
    const browser = await chromium.launch({ channel: "chromium", headless: true });
    t.after(async () => {
      await resetGeminiBrowserLeaseForTests();
      await browser.close().catch(() => {});
    });
    const openContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (options) => {
      const context = await openContext(options);
      await context.route("https://gemini.google.com/app", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>',
        })
      );
      return context;
    });
    t.mock.method(chromium, "launch", async () => browser);
    for (const stream of [false, true]) {
      const { response } = await new GeminiWebExecutor({ taskMode: true }).execute({
        model: "gemini-3.1-pro",
        body: { messages: [{ role: "user", content: "hello" }] },
        credentials: { apiKey: "__Secure-1PSID=fixture" },
        stream,
      });
      assert.equal(response.status, 401);
      const { error } = await response.json();
      assert.equal(error.type, "authentication_error");
      assert.equal(error.code, "web_account_login_required");
      assert.match(error.message, /session expired/i);
    }
  }
);
