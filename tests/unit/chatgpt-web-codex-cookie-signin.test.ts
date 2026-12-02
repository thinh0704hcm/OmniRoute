import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import * as login from "../../open-sse/vendor/codex-chatgpt-web/browser-login.ts";

const { chromium } = await loadPatchright();
const executablePath = [process.env.CHATGPT_WEB_CODEX_CHROME_PATH, chromium.executablePath()].find(
  (path): path is string => Boolean(path && existsSync(path))
);

test(
  "Codex cookie verification distinguishes sign-in, a challenge, and a missing sidebar",
  {
    skip: !executablePath && "Chromium is unavailable",
    timeout: 40_000,
  },
  async (t) => {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "__Secure-next-auth.session-token",
        value: "fixture-only",
        url: "https://chatgpt.com",
      },
    ]);
    const page = await context.newPage();
    await page.route("https://chatgpt.com/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      const body =
        path === "/login"
          ? '<button data-testid="login-button">Log in</button>'
          : path === "/challenge"
            ? '<title>Just a moment...</title><div id="challenge-stage">Checking</div>'
            : '<button data-testid="profile-button">Account</button>';
      return route.fulfill({ contentType: "text/html", body });
    });

    await page.goto("https://chatgpt.com/login");
    await assert.rejects(login.readSignedInCodexPicker(page), {
      message: "ChatGPT is signed out; paste a fresh cookie or use account sign-in",
    });
    await page.goto("https://chatgpt.com/challenge");
    await assert.rejects(login.readSignedInCodexPicker(page), {
      message: "ChatGPT requires a browser security check. No sign-in was attempted.",
    });
    await page.goto("https://chatgpt.com/");
    await assert.rejects(login.readSignedInCodexPicker(page), {
      message: "ChatGPT did not expose the sidebar menu for Codex mode.",
    });
  }
);
