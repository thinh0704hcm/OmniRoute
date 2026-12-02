import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { chatGptWebCodexRuntimeHeaded } from "../../src/shared/constants/chatgptWebCodex.ts";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import {
  CHATGPT_BROWSER_LAUNCH_FAILED,
  CHATGPT_BROWSER_LAUNCH_STATUS,
  ChatGptBrowserLaunchError,
} from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/adapter-error.ts";
import {
  bridgeToResponsesSSE,
  buildResponseJSON,
} from "../../open-sse/vendor/codex-chatgpt-web/bridge.ts";
import { openManagedChatGptBrowser } from "../../open-sse/vendor/codex-chatgpt-web/browser-runtime.ts";
import type { AdapterEvent } from "../../open-sse/vendor/codex-chatgpt-web/types.ts";

const chromiumError =
  "browserType.launch: Target page, context or browser has been closed\n" +
  "Call log:\n" +
  "  - <launching> /path/to/chrome --user-data-dir=/private/browser-profile\n" +
  "  - [pid=42][out] browser stdout\n" +
  "  29 × [pid=42][err] Fontconfig error: No writable cache directories\n" +
  "  - [pid=42][err] \x1b[2mMissing X server or $DISPLAY\x1b[22m\n" +
  "  - [pid=42][err] The platform failed to initialize. Exiting. api_key=sk-abcdefghijklmnopqrstuvwxyz012345\n";

test("Codex Web launches native headless Patchright Chromium without DISPLAY", async (t) => {
  const { chromium } = await loadPatchright();
  if (!existsSync(chromium.executablePath())) {
    t.skip("Patchright Chromium is unavailable");
    return;
  }
  const priorHeadless = process.env.CHATGPT_WEB_CODEX_HEADLESS;
  const priorDisplay = process.env.DISPLAY;
  t.after(() => {
    if (priorHeadless === undefined) delete process.env.CHATGPT_WEB_CODEX_HEADLESS;
    else process.env.CHATGPT_WEB_CODEX_HEADLESS = priorHeadless;
    if (priorDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = priorDisplay;
  });
  process.env.CHATGPT_WEB_CODEX_HEADLESS = "1";
  delete process.env.DISPLAY;
  const launch = chromium.launch.bind(chromium);
  const launched = t.mock.method(chromium, "launch", launch);
  const browser = await openManagedChatGptBrowser({ headed: chatGptWebCodexRuntimeHeaded() });
  try {
    assert.equal(launched.mock.calls[0].arguments[0]?.headless, true);
    assert.equal(launched.mock.calls[0].arguments[0]?.channel, "chromium");
    const page = await browser.newPage();
    await page.setContent('<div data-codex-composer="true" contenteditable="true">Ready</div>');
    assert.equal(await page.locator('[data-codex-composer="true"]').innerText(), "Ready");
  } finally {
    await browser.close();
  }
});

test("Chromium launch failures keep sanitized stderr and omit the command and stdout", () => {
  const error = new ChatGptBrowserLaunchError(new Error(chromiumError));
  assert.match(
    error.message,
    /browserType\.launch: Target page, context or browser has been closed/
  );
  assert.match(error.message, /Browser stderr: Fontconfig error/);
  assert.match(error.message, /Missing X server or \$DISPLAY/);
  assert.match(error.message, /The platform failed to initialize/);
  assert.doesNotMatch(error.message, /Call log|browser-profile|browser stdout|sk-abcdef|\x1b/);
});

test(
  "Playwright process failure reports the child stderr",
  { skip: process.platform === "win32" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "omni-codex-launch-"));
    try {
      const executablePath = join(directory, "chromium");
      await writeFile(
        executablePath,
        "#!/bin/sh\nprintf '%s\\n' 'test Chromium startup failure' >&2\nexit 22\n",
        { mode: 0o700 }
      );
      await assert.rejects(
        openManagedChatGptBrowser({ chromeExecutablePath: executablePath, headed: false }),
        (error) =>
          error instanceof ChatGptBrowserLaunchError &&
          /Browser stderr: test Chromium startup failure/.test(error.message)
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

test("Codex Responses reports the trusted startup error in JSON and failed SSE", async () => {
  const browserLaunchError = new ChatGptBrowserLaunchError(chromiumError);
  const event: AdapterEvent = {
    type: "error",
    status: CHATGPT_BROWSER_LAUNCH_STATUS,
    code: CHATGPT_BROWSER_LAUNCH_FAILED,
    message: browserLaunchError.message,
    browserLaunchError,
  };
  const response = buildResponseJSON([event], "instant");
  assert.equal(response.status, "failed");
  assert.deepEqual(response.error, {
    code: CHATGPT_BROWSER_LAUNCH_FAILED,
    type: "server_error",
    message: browserLaunchError.message,
  });
  async function* events() {
    yield event;
  }
  const stream = await new Response(bridgeToResponsesSSE(events(), "instant")).text();
  assert.match(stream, /event: response\.failed/);
  assert.match(stream, /chatgpt_browser_launch_failed/);
  assert.match(stream, /Browser stderr:.*Missing X server or \$DISPLAY/);
  assert.doesNotMatch(stream, /event: response\.completed|sk-abcdef/);

  const generic = buildResponseJSON([{ ...event, browserLaunchError: undefined }], "instant");
  assert.doesNotMatch(JSON.stringify(generic.error), /Browser stderr/);
});
