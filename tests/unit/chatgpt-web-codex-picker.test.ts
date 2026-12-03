import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import test from "node:test";
import { loadPatchright } from "../../open-sse/utils/optionalPatchright.ts";
import { isChatGptWebCodexModel } from "../../src/shared/constants/chatgptWebCodex.ts";

import {
  resolveCodexWebPickerRoute,
  resolveCodexWebPickerRouteWithRefresh,
} from "../../open-sse/executors/chatgpt-web-codex/models.ts";
import { openManagedChatGptBrowser } from "../../open-sse/vendor/codex-chatgpt-web/browser-runtime.ts";
import { captureChatGptPageUsage } from "../../open-sse/vendor/codex-chatgpt-web/adapters/chatgpt-web/page-usage.ts";
import {
  codexWebComposer,
  enterChatGptCodexMode,
  readChatGptCodexPicker,
  selectChatGptCodexPicker,
} from "../../open-sse/vendor/codex-chatgpt-web/codex-picker.ts";
import {
  parseChatGptWebUsage,
  readChatGptWebUsage,
} from "../../open-sse/vendor/codex-chatgpt-web/web-usage.ts";

const usageText = `Usage
Track your usage and check your limits
Your plan
Your subscription is managed through ChatGPT. Go to Settings > Billing on Web to manage or cancel your plan
ChatGPT Plus
₹1,999 / month
Plan limits
Shared across Codex, Work, Workspace Agents, and ChatGPT for Excel. Chat conversations are not included. To increase usage, buy credits.
5-hour limit
Resets in 4h 37m63% left
Weekly limit
Resets in 1d 19h55% left
Usage limit resets
Full reset (Weekly + 5 hr)
Expires Dec 26, 1:16 PM GMT+7
Credits
0 credits remaining
Current balance
Credit usage history
No credit usage recorded yet`;

test("web Usage overview reads the displayed plan, both percentages and resets, and explicit zero credits", () => {
  const usage = parseChatGptWebUsage(usageText, Date.parse("2026-11-29T01:00:00Z"));
  assert.equal(usage.plan, "ChatGPT Plus");
  assert.equal(usage.creditsRemaining, 0);
  assert.equal(usage.quotas.five_hour.remainingPercentage, 63);
  assert.equal(usage.quotas.weekly.remainingPercentage, 55);
  assert.equal(usage.quotas.five_hour.resetAt, "2026-11-29T05:37:00.000Z");
  assert.equal(usage.quotas.weekly.resetAt, "2026-11-30T20:00:00.000Z");
  assert.equal(usage.quotas.weekly.isPercentageOnly, true);
  assert.deepEqual(parseChatGptWebUsage("Upgrade to ChatGPT Plus. 50% remaining."), { quotas: {} });
  assert.equal(
    parseChatGptWebUsage("Plan limits 5-hour limit 12% left").quotas.five_hour.resetAt,
    null
  );
});

test("web route resolution uses this account's visible model and effort choices", () => {
  assert.equal(isChatGptWebCodexModel("cgpt-codex/gpt-6.2-sol"), true);
  assert.equal(isChatGptWebCodexModel("chatgpt-web-codex/gpt-6.2-sol"), true);
  const catalog = [
    {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      efforts: ["medium", "high"],
      defaultEffort: "medium",
    },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", efforts: ["high"] },
  ] as const;
  const entries = catalog.map((entry) => ({ ...entry, efforts: [...entry.efforts] }));
  assert.equal(
    resolveCodexWebPickerRoute("cgpt-codex/gpt-6.2-sol", undefined, entries).effort,
    "medium"
  );
  assert.equal(
    resolveCodexWebPickerRoute("cgpt-codex/gpt-6.2-astra", "high", entries).modelId,
    "gpt-6.2-astra"
  );
  assert.throws(
    () => resolveCodexWebPickerRoute("gpt-6.2-astra", "low", entries),
    /does not expose (?:or confirm )?low/
  );
  assert.throws(
    () => resolveCodexWebPickerRoute("gpt-5.6-luna", undefined, entries),
    /does not expose model/
  );
});

test("legacy Codex aliases select the newest model in their family that offers the fixed effort", () => {
  const catalog = [
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", efforts: ["low", "high"] },
    { id: "gpt-6-sol", name: "GPT-6 Sol", efforts: ["low", "high"] },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", efforts: ["low", "high"] },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["medium", "high", "xhigh"] },
  ] satisfies Parameters<typeof resolveCodexWebPickerRoute>[2];
  assert.deepEqual(resolveCodexWebPickerRoute("cgpt-codex/instant", undefined, catalog), {
    id: "instant",
    modelId: "gpt-6.1-sol",
    effort: "low",
  });
  assert.equal(resolveCodexWebPickerRoute("high", "high", catalog).modelId, "gpt-6.2-sol");
  assert.throws(() => resolveCodexWebPickerRoute("instant", "high", catalog), /incompatible/);
  assert.throws(() => resolveCodexWebPickerRoute("pro", undefined, catalog), /does not expose max/);
});

test("a missing real model triggers one picker refresh and still requires an exact match", async (t) => {
  const cached = [
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", efforts: ["high"] },
  ] satisfies Parameters<typeof resolveCodexWebPickerRoute>[2];
  const refresh = t.mock.fn(async () => [
    ...cached,
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["high" as const] },
  ]);
  const route = await resolveCodexWebPickerRouteWithRefresh("gpt-6.2-sol", "high", cached, refresh);
  assert.equal(route.modelId, "gpt-6.2-sol");
  assert.equal(refresh.mock.callCount(), 1);
  await assert.rejects(
    resolveCodexWebPickerRouteWithRefresh("gpt-6.2-luna", "high", cached, refresh),
    /does not expose model gpt-6.2-luna/
  );
  assert.equal(refresh.mock.callCount(), 2);
});

const { chromium } = await loadPatchright();
const chromiumPath = [
  process.env.CHATGPT_WEB_CODEX_CHROME_PATH,
  chromium.executablePath(),
  "/usr/bin/chromium",
].find((path): path is string => Boolean(path && existsSync(path)));

test(
  "Codex mode waits for an existing composer and only closes the payment dialog",
  {
    skip: !chromiumPath && "Chromium is unavailable",
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codex-picker-"));
    const previousHome = process.env.CODEX_CHATGPT_WEB_HOME;
    process.env.CODEX_CHATGPT_WEB_HOME = root;
    t.after(() => {
      if (previousHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
      else process.env.CODEX_CHATGPT_WEB_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    });
    const browser = await openManagedChatGptBrowser({
      chromeExecutablePath: chromiumPath,
      headed: false,
    });
    try {
      const page = await browser.newPage();
      await page.route("https://chatgpt.com/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
        <dialog open>
          <h2>Review payment method</h2>
          <button onclick="document.body.dataset.paymentClicked = 'true'">Pay now</button>
          <button onclick="document.body.dataset.paymentClicked = 'true'">Add new</button>
          <button onclick="this.closest('dialog').close()">Close dialog</button>
        </dialog>
        <div contenteditable="true" data-codex-composer="true" hidden>Ready</div>`,
        })
      );
      await page.goto("https://chatgpt.com/");
      const opening = enterChatGptCodexMode(page);
      await page.locator("dialog").waitFor({ state: "hidden" });
      await page.locator('[data-codex-composer="true"]').evaluate((element) => {
        (element as HTMLElement).hidden = false;
      });
      await opening;
      assert.equal(await codexWebComposer(page).count(), 1);
      assert.equal(await page.locator("body").getAttribute("data-payment-clicked"), null);
      await page.goto("about:blank");
      await assert.rejects(enterChatGptCodexMode(page), { code: "chatgpt_codex_mode_unavailable" });
      const diagnostics = join(root, "diagnostics", "browser-turns");
      const [failure] = readdirSync(diagnostics);
      assert.deepEqual(
        JSON.parse(
          readFileSync(join(diagnostics, failure, "codex-navigation-failed.json"), "utf8")
        ),
        {
          stage: "sidebar",
          openedMenu: false,
          selectedCodex: false,
          dismissedPayment: false,
        }
      );
    } finally {
      await browser.close();
    }
  }
);

test(
  "Codex mode ignores a non-dismissible Review payment method dialog when composer is available and never clicks billing controls",
  {
    skip: !chromiumPath && "Chromium is unavailable",
    timeout: 20_000,
  },
  async () => {
    const browser = await openManagedChatGptBrowser({
      chromeExecutablePath: chromiumPath,
      headed: false,
    });
    try {
      const page = await browser.newPage();
      await page.route("https://chatgpt.com/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
          <dialog open>
            <h2>Review payment method</h2>
            <button onclick="document.body.dataset.paymentClicked = 'true'">Pay now</button>
            <button onclick="document.body.dataset.paymentClicked = 'true'">Add new</button>
          </dialog>
          <div contenteditable="true" data-codex-composer="true">Ready</div>`,
        })
      );
      await page.goto("https://chatgpt.com/");
      const started = Date.now();
      await enterChatGptCodexMode(page);
      assert.ok(
        Date.now() - started < 5_000,
        "non-blocking payment dialog must not delay Codex mode"
      );
      assert.equal(await codexWebComposer(page).count(), 1);
      assert.equal(await page.locator("body").getAttribute("data-payment-clicked"), null);
    } finally {
      await browser.close();
    }
  }
);

test(
  "Codex mode distinguishes a missing sidebar entry from a missing composer",
  { skip: !chromiumPath && "Chromium is unavailable", timeout: 40_000 },
  async (t) => {
    const browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route("https://chatgpt.com/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
          <nav id="app-shell-sidebar">
            <button aria-haspopup="dialog" onclick="document.querySelector('dialog').showModal()">Explore</button>
          </nav>
          <dialog><span>Another app</span></dialog>`,
      })
    );
    await page.goto("https://chatgpt.com/");
    await assert.rejects(enterChatGptCodexMode(page), {
      code: "chatgpt_codex_mode_unavailable",
      message: "ChatGPT did not expose a Codex entry in the sidebar menu.",
    });
  }
);

test(
  "Codex sidebar retries a normal Explore click after a transient timeout",
  { skip: !chromiumPath && "Chromium is unavailable", timeout: 25_000 },
  async (t) => {
    const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route("https://chatgpt.com/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
          <nav id="app-shell-sidebar">
            <button aria-haspopup="dialog" onclick="document.querySelector('dialog').showModal()">Explore</button>
          </nav>
          <div id="loading" style="position:fixed;inset:0;z-index:10"></div>
          <dialog>
            <button id="app-builtin:codex"
              onclick="this.closest('dialog').close();document.querySelector('main').hidden=false">
              Codex
            </button>
          </dialog>
          <main hidden><div contenteditable="true" data-codex-composer="true">Ready</div></main>
          <script>setTimeout(() => document.querySelector('#loading').remove(), 10_500)</script>`,
      })
    );
    await page.goto("https://chatgpt.com/");
    await enterChatGptCodexMode(page);
    assert.equal(await codexWebComposer(page).count(), 1);
  }
);

test(
  "Patchright verifies Codex picker selections, page usage, and account quota",
  {
    skip: !chromiumPath && "Chromium is unavailable",
  },
  async () => {
    const browser = await openManagedChatGptBrowser({
      chromeExecutablePath: chromiumPath,
      headed: false,
    });
    try {
      const page = await browser.newPage();
      const fixture = `<!doctype html>
      <div id="app-shell-sidebar"><div><nav><div class="group/nav-list">
        <a>Chat</a><a>Work</a><a>Plugins</a><a>Projects</a>
        <button aria-haspopup="dialog" onclick="items.hidden = false"><span><svg width="4" height="4"></svg>Explore</span></button>
      </div></nav></div></div>
      <div id="items" role="menu" hidden><button id="_R_fixture_-builtin:codex" role="menuitem" onclick="enter()">Codex</button></div>
      <div contenteditable="true" role="textbox" id="ordinary">Chat</div>
      <div hidden id="codexMode">
        <div contenteditable="true" role="textbox" data-codex-composer="true" aria-label="Do anything" style="min-height: 20px"></div>
        <button id="model" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="openMenu(model,models)">
          <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Sol</span>
        </button>
        <div id="models" role="menu" hidden>
          <button role="menuitemradio" aria-checked="true" onclick="selectModel(this)">GPT-6.2 Sol</button>
          <button role="menuitemradio" aria-checked="false" onclick="selectModel(this)">GPT-6.2 Astra</button>
          <button role="menuitemradio" disabled>GPT-6.2 Terra</button>
        </div>
        <button id="effort" aria-label="Reasoning effort" aria-haspopup="menu" aria-controls="efforts" aria-expanded="false"
          onclick="showEfforts()">Effort</button>
        <div id="efforts" role="menu" hidden></div>
      </div>
      <script>
        function enter() { items.hidden = true; ordinary.hidden = true; codexMode.hidden = false; }
        const defaults = { "GPT-6.2 Sol": "Medium", "GPT-6.2 Astra": "High" };
        function openMenu(trigger,panel) {
          panel.hidden = !panel.hidden;
          trigger.setAttribute("aria-expanded", String(!panel.hidden));
        }
        function closeMenus() {
          for (const [trigger,panel] of [[model,models],[effort,efforts]]) {
            panel.hidden = true; trigger.setAttribute("aria-expanded", "false");
          }
        }
        function selectModel(button) {
          model.firstElementChild.textContent = button.textContent;
          for (const row of models.children) row.setAttribute("aria-checked", String(row === button));
          closeMenus();
        }
        function showEfforts() {
          const name = model.firstElementChild.textContent;
          efforts.replaceChildren();
          if (name.endsWith("Astra")) {
            const slider = document.createElement("div");
            const values = ["High", "Extra High"];
            slider.tabIndex = 0;
            slider.setAttribute("role", "slider");
            slider.setAttribute("aria-valuemin", "1");
            slider.setAttribute("aria-valuemax", "2");
            const status = document.createElement("span");
            status.setAttribute("role", "status");
            function update(value) {
              slider.setAttribute("aria-valuenow", String(value));
              const label = value === 1 ? "Extended" : "Extra High";
              status.textContent = name + " " + label + ", " + value + " of 2.";
              defaults[name] = values[value - 1];
            }
            update(values.indexOf(defaults[name]) + 1);
            slider.onkeydown = (event) => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              const previous = Number(slider.getAttribute("aria-valuenow"));
              update(Math.min(2, Math.max(1, previous + (event.key === "ArrowRight" ? 1 : -1))));
            };
            slider.style.minHeight = "20px";
            efforts.append(slider, status);
            openMenu(effort,efforts);
            return;
          }
          for (const label of name.endsWith("Sol") ? ["Medium","High"] : ["High","Extra High"]) {
            const row = document.createElement("button");
            row.setAttribute("role","menuitemradio");
            row.setAttribute("aria-checked", String(label === defaults[name]));
            row.textContent = label;
            row.onclick = () => { defaults[name] = label; closeMenus(); };
            efforts.append(row);
          }
          openMenu(effort,efforts);
        }
        document.addEventListener("keydown", event => { if (event.key === "Escape") closeMenus(); });
      </script>`;
      await page.route("https://chatgpt.com/", (route) =>
        route.fulfill({ contentType: "text/html", body: fixture })
      );
      await page.route("https://chatgpt.com/settings/usage?tab=overview", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<h1>Usage</h1><h2>Plan limits</h2><pre>" + usageText + "</pre>",
        })
      );
      await page.goto("https://chatgpt.com/");
      assert.equal(await codexWebComposer(page).count(), 0);
      const models = await readChatGptCodexPicker(page);
      assert.deepEqual(
        models.map(({ id, efforts }) => [id, efforts]),
        [
          ["gpt-6.2-sol", ["medium", "high"]],
          ["gpt-6.2-astra", ["medium", "high"]],
        ]
      );
      assert.equal(await codexWebComposer(page).count(), 1);
      assert.match(await page.locator("#model").innerText(), /Sol/);
      await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "xhigh" });
      assert.match(await page.locator("#model").innerText(), /Astra/);
      assert.equal(
        await page.evaluate(() =>
          document.querySelector('[aria-controls="efforts"]')?.getAttribute("aria-expanded")
        ),
        "false"
      );
      await assert.rejects(
        selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "low" }),
        /does not expose (?:or confirm )?low/
      );
      await page.route("https://chatgpt.com/backend-api/f/conversation", (route) =>
        route.fulfill({
          contentType: "text/event-stream",
          body: `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              object: "response",
              status: "completed",
              usage: {
                input_tokens: 510,
                output_tokens: 21,
                total_tokens: 531,
                input_tokens_details: { cached_tokens: 256 },
              },
            },
          })}\n\n`,
        })
      );
      const capture = captureChatGptPageUsage(page);
      try {
        await page.evaluate(async () => {
          const result = await fetch("/backend-api/f/conversation", { method: "POST" });
          await result.text();
        });
        assert.equal((await capture.read())?.cachedInputTokens, 256);
      } finally {
        capture.dispose();
      }
      const usage = await readChatGptWebUsage(page);
      assert.equal(usage.plan, "ChatGPT Plus");
      assert.equal(usage.quotas.weekly.remaining, 55);
    } finally {
      await browser.close();
    }
  }
);

type SliderFixture = {
  labels: string[];
  min: number;
  now: number;
  /** Lowest value the UI accepts; below it the key is ignored (plan-gated levels). */
  floor?: number;
  /** Radix closes the menu when the slider ignores ArrowLeft at its floor. */
  closeAtFloor?: boolean;
};

function sliderFixture({ labels, min, now, floor = min, closeAtFloor = false }: SliderFixture) {
  const max = min + labels.length - 1;
  // ChatGPT nests an ARIA-only slider inside a focusable menu row; only the row handles keys.
  return `<!doctype html>
      <div id="app-shell-sidebar"><div><nav><div class="group/nav-list">
        <a>Chat</a><a>Work</a><a>Plugins</a><a>Projects</a>
        <button aria-haspopup="dialog" onclick="items.hidden = false"><span><svg width="4" height="4"></svg>Explore</span></button>
      </div></nav></div></div>
      <div id="items" role="menu" hidden><button id="_R_fixture_-builtin:codex" role="menuitem" onclick="enter()">Codex</button></div>
      <div contenteditable="true" role="textbox" id="ordinary">Chat</div>
      <div hidden id="codexMode">
        <div contenteditable="true" role="textbox" data-codex-composer="true" aria-label="Do anything" style="min-height: 20px"></div>
        <button id="model" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggle()">
          <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Astra</span>
        </button>
        <div id="models" role="menu" hidden>
          <button role="menuitemradio" aria-checked="true" onclick="closeMenu()">GPT-6.2 Astra</button>
          <div role="menuitem" tabindex="-1" aria-label="Intelligence" data-reasoning-slider="true" id="row" style="min-height: 20px">
            <div role="slider" id="slider" aria-valuemin="${min}" aria-valuemax="${max}" aria-valuenow="${now}" style="min-height: 10px"></div>
            <span role="status" id="effortStatus"></span>
          </div>
        </div>
      </div>
      <script>
        const labels = ${JSON.stringify(labels)};
        const min = ${min}, max = ${max}, floor = ${floor}, closeAtFloor = ${closeAtFloor};
        function enter() { items.hidden = true; ordinary.hidden = true; codexMode.hidden = false; }
        function update(value) {
          slider.setAttribute("aria-valuenow", String(value));
          effortStatus.textContent =
            "GPT-6.2 Astra " + labels[value - min] + ", " + (value - min + 1) + " of " + labels.length + ".";
        }
        update(${now});
        function toggle() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
        }
        function closeMenu() { models.hidden = true; model.setAttribute("aria-expanded", "false"); }
        row.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          const previous = Number(slider.getAttribute("aria-valuenow"));
          const next = previous + (event.key === "ArrowRight" ? 1 : -1);
          if (next < floor && closeAtFloor) return closeMenu();
          update(Math.min(max, Math.max(floor, next)));
        });
        document.addEventListener("keydown", event => { if (event.key === "Escape") closeMenu(); });
      </script>`;
}

async function withSliderPage(
  fixture: string,
  run: (page: import("playwright-core").Page) => Promise<void>
) {
  const browser = await openManagedChatGptBrowser({
    chromeExecutablePath: chromiumPath,
    headed: false,
  });
  try {
    const page = await browser.newPage();
    await page.route("https://chatgpt.com/", (route) =>
      route.fulfill({ contentType: "text/html", body: fixture })
    );
    await page.goto("https://chatgpt.com/");
    await run(page);
  } finally {
    await browser.close();
  }
}

const pickerSummary = (models: Awaited<ReturnType<typeof readChatGptCodexPicker>>) =>
  models.map(({ id, efforts, defaultEffort }) => [id, efforts, defaultEffort]);

test(
  "Codex picker moves an effort slider whose keyboard handling lives on its menu row",
  { skip: !chromiumPath && "Chromium is unavailable" },
  () =>
    withSliderPage(
      sliderFixture({ labels: ["Light", "Standard", "Extended"], min: 1, now: 2 }),
      async (page) => {
        assert.deepEqual(pickerSummary(await readChatGptCodexPicker(page)), [
          ["gpt-6.2-astra", ["low", "medium", "high"], "medium"],
        ]);
        assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "2");
      }
    )
);

// Live shape: "Standard, 2 of 4" with aria 0-3 at 1, and the UI never moves below 1.
const gatedSlider = {
  labels: ["Light", "Standard", "Extended", "Max"],
  min: 0,
  now: 1,
  floor: 1,
};

test(
  "Codex picker treats an effort level the slider will not reach as a boundary",
  { skip: !chromiumPath && "Chromium is unavailable" },
  () =>
    withSliderPage(sliderFixture(gatedSlider), async (page) => {
      assert.deepEqual(pickerSummary(await readChatGptCodexPicker(page)), [
        ["gpt-6.2-astra", ["medium", "high", "max"], "medium"],
      ]);
      assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "1");
    })
);

test(
  "Codex picker keeps scanning when an ignored effort key closes the menu",
  { skip: !chromiumPath && "Chromium is unavailable" },
  () =>
    withSliderPage(sliderFixture({ ...gatedSlider, closeAtFloor: true }), async (page) => {
      assert.deepEqual(pickerSummary(await readChatGptCodexPicker(page)), [
        ["gpt-6.2-astra", ["medium", "high", "max"], "medium"],
      ]);
      assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "1");
    })
);

test(
  "Codex picker selects a reachable effort on a gated slider and rejects an unreachable one",
  { skip: !chromiumPath && "Chromium is unavailable" },
  () =>
    withSliderPage(sliderFixture({ ...gatedSlider, closeAtFloor: true }), async (page) => {
      await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "high" });
      assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "2");
      await assert.rejects(
        selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "low" }),
        /does not expose (?:or confirm )?low/
      );
    })
);

test(
  "Codex picker reads unified scrollable model list and effort slider once without clicking every model",
  { skip: !chromiumPath && "Chromium is unavailable", timeout: 30_000 },
  async () => {
    const unifiedFixture = `<!doctype html>
      <div contenteditable="true" role="textbox" data-codex-composer="true" aria-label="Do anything" style="min-height: 20px"></div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggleMenu()">
        <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Sol</span>
      </button>
      <div id="models" role="menu" data-testid="composer-intelligence-picker-content" hidden style="max-height:140px;overflow-y:auto;position:relative">
        <div id="effortView">
          <div role="menuitem" tabindex="-1" aria-label="Intelligence" data-reasoning-slider="true" id="row" style="min-height:20px">
            <div role="slider" id="slider" aria-valuemin="0" aria-valuemax="3" aria-valuenow="1" style="min-height:10px"></div>
            <span role="status" id="effortStatus"></span>
          </div>
          <button id="viewToggle" data-model-picker-view-toggle="true" onclick="switchToModels()">Models</button>
        </div>
        <div id="modelView" hidden>
          <button role="menuitemradio" aria-checked="true" onclick="pickModel(this)">GPT-6.2 Sol</button>
          <button role="menuitemradio" aria-checked="false" onclick="pickModel(this)">GPT-6.2 Astra</button>
          <button role="menuitemradio" aria-checked="false" onclick="pickModel(this)">GPT-6.2 Luna</button>
          <button role="menuitemradio" aria-checked="false" onclick="pickModel(this)">GPT-6.1 Sol</button>
          <button role="menuitemradio" aria-checked="false" onclick="pickModel(this)">GPT-6 Sol</button>
          <button role="menuitemradio" aria-checked="false" onclick="pickModel(this)">GPT-5.6 Sol</button>
          <button role="menuitemradio" disabled>GPT-6.2 Terra</button>
        </div>
      </div>
      <div style="position:fixed;bottom:0;left:0;right:0;height:40px;z-index:20">Composer footer</div>
      <script>
        document.body.dataset.modelClicks = "0";
        document.body.dataset.toggleClicks = "0";
        document.body.dataset.sliderMoves = "0";
        const labels = ["Light", "Standard", "Extended", "Max"];
        function updateSlider(value) {
          slider.setAttribute("aria-valuenow", String(value));
          effortStatus.textContent = "GPT-6.2 Sol " + labels[value] + ", " + (value + 1) + " of 4.";
        }
        updateSlider(1);
        function toggleMenu() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
          if (!models.hidden) {
            effortView.hidden = false;
            modelView.hidden = true;
          }
        }
        function closeMenu() {
          models.hidden = true;
          model.setAttribute("aria-expanded", "false");
        }
        function switchToModels() {
          document.body.dataset.toggleClicks = String(Number(document.body.dataset.toggleClicks) + 1);
          effortView.hidden = true;
          modelView.hidden = false;
        }
        function pickModel(button) {
          document.body.dataset.modelClicks = String(Number(document.body.dataset.modelClicks) + 1);
          model.firstElementChild.textContent = button.textContent;
          for (const row of modelView.children) row.setAttribute("aria-checked", String(row === button));
          closeMenu();
        }
        row.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          document.body.dataset.sliderMoves = String(Number(document.body.dataset.sliderMoves) + 1);
          const previous = Number(slider.getAttribute("aria-valuenow"));
          const next = previous + (event.key === "ArrowRight" ? 1 : -1);
          if (next < 1) return closeMenu();
          updateSlider(Math.min(3, Math.max(1, next)));
        });
        document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenu(); });
      </script>`;
    const started = Date.now();
    await withSliderPage(unifiedFixture, async (page) => {
      const models = await readChatGptCodexPicker(page);
      assert.ok(Date.now() - started < 10_000, "single-pass picker read should finish quickly");
      assert.deepEqual(
        models.map(({ id, efforts, defaultEffort }) => [id, efforts, defaultEffort]),
        [
          ["gpt-6.2-sol", ["medium", "high", "max"], "medium"],
          ["gpt-6.2-astra", ["medium", "high", "max"], "medium"],
          ["gpt-6.2-luna", ["medium", "high", "max"], "medium"],
          ["gpt-6.1-sol", ["medium", "high", "max"], "medium"],
          ["gpt-6-sol", ["medium", "high", "max"], "medium"],
          ["gpt-5.6-sol", ["medium", "high", "max"], "medium"],
        ]
      );
      const counters = await page.evaluate(() => ({
        modelClicks: Number(document.body.dataset.modelClicks),
        toggleClicks: Number(document.body.dataset.toggleClicks),
        sliderNow: document.querySelector("#slider")?.getAttribute("aria-valuenow"),
        expanded: document.querySelector("#model")?.getAttribute("aria-expanded"),
      }));
      assert.equal(counters.modelClicks, 0, "readChatGptCodexPicker must not click through models");
      assert.ok(counters.toggleClicks <= 1, "view toggle should be clicked at most once");
      assert.equal(counters.sliderNow, "1");
      assert.equal(counters.expanded, "false");
    });
  }
);

test(
  "Codex picker selects slider effort in direct order and bounds restore on non-monotonic sliders",
  { skip: !chromiumPath && "Chromium is unavailable", timeout: 30_000 },
  async () => {
    const directionalFixture = `<!doctype html>
      <div contenteditable="true" role="textbox" data-codex-composer="true" style="min-height:20px"></div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggle()">
        <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Astra</span>
      </button>
      <div id="models" role="menu" hidden>
        <button role="menuitemradio" aria-checked="true" onclick="closeMenu()">GPT-6.2 Astra</button>
        <div role="menuitem" tabindex="-1" aria-label="Intelligence" data-reasoning-slider="true" id="row" style="min-height:20px">
          <div role="slider" id="slider" aria-valuemin="0" aria-valuemax="3" aria-valuenow="2" style="min-height:10px"></div>
          <span role="status" id="effortStatus"></span>
        </div>
      </div>
      <script>
        document.body.dataset.arrowsLeft = "0";
        document.body.dataset.arrowsRight = "0";
        const labels = ["Light", "Standard", "Extended", "Max"];
        function update(value) {
          slider.setAttribute("aria-valuenow", String(value));
          effortStatus.textContent = "GPT-6.2 Astra " + labels[value] + ", " + (value + 1) + " of 4.";
        }
        update(2);
        function toggle() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
        }
        function closeMenu() { models.hidden = true; model.setAttribute("aria-expanded", "false"); }
        row.addEventListener("keydown", (event) => {
          if (event.key === "ArrowLeft") document.body.dataset.arrowsLeft = String(Number(document.body.dataset.arrowsLeft) + 1);
          if (event.key === "ArrowRight") document.body.dataset.arrowsRight = String(Number(document.body.dataset.arrowsRight) + 1);
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const previous = Number(slider.getAttribute("aria-valuenow"));
          const next = previous + (event.key === "ArrowRight" ? 1 : -1);
          // Ceiling gated at 2, so ArrowRight is ignored.
          update(Math.min(2, Math.max(0, next)));
        });
        document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenu(); });
      </script>`;
    await withSliderPage(directionalFixture, async (page) => {
      await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "medium" });
      const result = await page.evaluate(() => ({
        now: document.querySelector("#slider")?.getAttribute("aria-valuenow"),
        arrows: {
          left: Number(document.body.dataset.arrowsLeft),
          right: Number(document.body.dataset.arrowsRight),
        },
      }));
      assert.equal(result.now, "1");
      assert.deepEqual(result.arrows, { left: 1, right: 0 });
    });

    const jumpingSliderFixture = `<!doctype html>
      <div contenteditable="true" role="textbox" data-codex-composer="true" style="min-height:20px"></div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggle()">
        <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Astra</span>
      </button>
      <div id="models" role="menu" hidden>
        <button role="menuitemradio" aria-checked="true" onclick="closeMenu()">GPT-6.2 Astra</button>
        <div role="menuitem" tabindex="-1" aria-label="Intelligence" data-reasoning-slider="true" id="row" style="min-height:20px">
          <div role="slider" id="slider" aria-valuemin="0" aria-valuemax="3" aria-valuenow="1" style="min-height:10px"></div>
          <span role="status" id="effortStatus"></span>
        </div>
      </div>
      <script>
        document.body.dataset.keyCount = "0";
        const labels = ["Light", "Standard", "Extended", "Max"];
        function update(value) {
          slider.setAttribute("aria-valuenow", String(value));
          effortStatus.textContent = "GPT-6.2 Astra " + labels[value] + ", " + (value + 1) + " of 4.";
        }
        update(1);
        function toggle() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
        }
        function closeMenu() { models.hidden = true; model.setAttribute("aria-expanded", "false"); }
        row.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          document.body.dataset.keyCount = String(Number(document.body.dataset.keyCount) + 1);
          const previous = Number(slider.getAttribute("aria-valuenow"));
          // Deliberately skips over initial value 1 (1 -> 3 -> 0 -> 3 -> 0) to test bounded restore.
          if (event.key === "ArrowRight") update(previous === 1 ? 3 : previous === 0 ? 3 : 3);
          else update(previous === 3 ? 0 : 0);
        });
        document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenu(); });
      </script>`;
    const started = Date.now();
    await withSliderPage(jumpingSliderFixture, async (page) => {
      const models = await readChatGptCodexPicker(page);
      assert.ok(Date.now() - started < 10_000, "bounded restore must not loop on jumping slider");
      assert.equal(models[0]?.id, "gpt-6.2-astra");
      const keyCount = Number(await page.evaluate(() => document.body.dataset.keyCount));
      assert.ok(keyCount <= 10, `expected bounded keyCount, got ${keyCount}`);
    });
  }
);

test(
  "Codex picker waits for async Escape close before reopening and dismisses late Not now payment prompts",
  { skip: !chromiumPath && "Chromium is unavailable", timeout: 25_000 },
  async () => {
    const asyncCloseFixture = `<!doctype html>
      <div contenteditable="true" role="textbox" data-codex-composer="true" style="min-height:20px"></div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggle()">
        <span class="ModelPickerTriggerModelGroup-fixture">GPT-6.2 Sol</span>
      </button>
      <div id="models" role="menu" hidden>
        <div id="modelView">
          <button role="menuitemradio" aria-checked="true" onclick="pick(this)">GPT-6.2 Sol</button>
          <button role="menuitemradio" aria-checked="false" onclick="pick(this)">GPT-6.2 Astra</button>
        </div>
        <button id="viewToggle" data-model-picker-view-toggle="true" onclick="showEffort()">Effort</button>
        <div id="effortView" hidden>
          <div role="menuitem" tabindex="-1" aria-label="Intelligence" data-reasoning-slider="true" id="row" style="min-height:20px">
            <div role="slider" id="slider" aria-valuemin="0" aria-valuemax="2" aria-valuenow="0" style="min-height:10px"></div>
            <span role="status" id="effortStatus"></span>
          </div>
        </div>
      </div>
      <script>
        const labels = ["Light", "Standard", "Extended"];
        function update(value) {
          slider.setAttribute("aria-valuenow", String(value));
          effortStatus.textContent = "GPT-6.2 Astra " + labels[value] + ", " + (value + 1) + " of 3.";
        }
        update(0);
        function toggle() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
          if (!models.hidden) {
            modelView.hidden = false;
            viewToggle.hidden = false;
            effortView.hidden = true;
          }
        }
        function closeMenuNow() {
          models.hidden = true;
          model.setAttribute("aria-expanded", "false");
        }
        function pick(button) {
          model.firstElementChild.textContent = button.textContent;
          for (const row of modelView.children) row.setAttribute("aria-checked", String(row === button));
          // Stays open until Escape, matching Radix menus that wait for animation/Escape.
        }
        function showEffort() {
          modelView.hidden = true;
          viewToggle.hidden = true;
          effortView.hidden = false;
        }
        row.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const prev = Number(slider.getAttribute("aria-valuenow"));
          update(Math.min(2, Math.max(0, prev + (event.key === "ArrowRight" ? 1 : -1))));
        });
        document.addEventListener("keydown", (event) => {
          if (event.key === "Escape") setTimeout(closeMenuNow, 150);
        });
      </script>`;
    const started = Date.now();
    await withSliderPage(asyncCloseFixture, async (page) => {
      await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "high" });
      assert.ok(Date.now() - started < 5_000, "async Escape close must not stall menu reopen");
      assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "2");
    });

    const latePaymentFixture = `<!doctype html>
      <div id="app-shell-sidebar">
        <button aria-haspopup="dialog" onclick="items.hidden = false">Explore</button>
      </div>
      <div id="items" role="menu" hidden>
        <button id="app-builtin:codex" role="menuitem" onclick="items.hidden = true; composer.hidden = false">Codex</button>
      </div>
      <div id="composer" contenteditable="true" data-codex-composer="true" hidden>Ready</div>
      <dialog id="pay">
        <h2>Review payment method</h2>
        <button onclick="document.body.dataset.billingClicked = 'true'">Pay now</button>
        <button onclick="this.closest('dialog').close(); composer.hidden = false;">Not now</button>
      </dialog>
      <script>
        pay.hidden = true;
        setTimeout(() => { pay.hidden = false; pay.showModal(); composer.hidden = true; }, 400);
      </script>`;
    await withSliderPage(latePaymentFixture, async (page) => {
      const paymentStart = Date.now();
      await enterChatGptCodexMode(page);
      assert.ok(Date.now() - paymentStart < 5_000, "late Not now payment dialog must dismiss fast");
      assert.equal(await codexWebComposer(page).count(), 1);
      assert.equal(await page.locator("body").getAttribute("data-billing-clicked"), null);
    });

    const multipleTriggersFixture = `<!doctype html>
      <div id="app-shell-sidebar">
        <button aria-haspopup="menu" aria-expanded="false">
          <span class="ModelPickerTriggerModelGroup-sidebar">Regular Chat</span>
        </button>
      </div>
      <main>
        <div contenteditable="true" data-codex-composer="true" style="min-height: 20px">Ready</div>
        <button data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="pm" aria-expanded="false"
          onclick="pm.hidden=false;this.setAttribute('aria-expanded','true')">
          <span class="ModelPickerTriggerModelGroup-codex">GPT-6.2 Sol</span>
        </button>
        <div id="pm" role="menu" hidden>
          <button role="menuitemradio" aria-checked="true">GPT-6.2 Sol</button>
          <button role="menuitemradio" aria-checked="false">Low</button>
        </div>
      </main>`;
    await withSliderPage(multipleTriggersFixture, async (page) => {
      const models = await readChatGptCodexPicker(page);
      assert.deepEqual(
        models.map((m) => m.id),
        ["gpt-6.2-sol"]
      );
    });
  }
);

test("enterChatGptCodexMode recovers when Codex item click times out", async () => {
  let composerVisible = false;
  let menuOpen = false;
  let itemClickCalls = 0;
  const makeLoc = (kind: string): Locator => {
    const loc = {
      filter: () => loc,
      and: () => loc,
      or: () => loc,
      first: () => loc,
      locator: (sel: string) => {
        if (sel.includes("builtin:codex")) return makeLoc("codexItem");
        if (sel.includes("explore") || sel.includes("more")) return makeLoc("trigger");
        if (sel.includes("data-codex-composer")) return makeLoc("composer");
        return makeLoc("other");
      },
      getByRole: (_role: string, opts?: { name?: RegExp }) => {
        if (opts?.name?.test("explore")) return makeLoc("exploreTrigger");
        return makeLoc("empty");
      },
      count: async () => {
        if (kind === "composer") return composerVisible ? 1 : 0;
        if (kind === "codexItem") return menuOpen ? 1 : 0;
        if (kind === "exploreTrigger") return 1;
        return 0;
      },
      click: async () => {
        if (kind === "exploreTrigger") {
          menuOpen = true;
          return;
        }
        if (kind === "codexItem") {
          itemClickCalls += 1;
          if (itemClickCalls === 1) {
            menuOpen = false;
            throw Object.assign(new Error("Timeout"), { name: "TimeoutError" });
          }
          composerVisible = true;
        }
      },
      press: async () => {
        composerVisible = true;
      },
    } as unknown as Locator;
    return loc;
  };
  const page = {
    url: () => "https://chatgpt.com/",
    isClosed: () => false,
    getByRole: () => makeLoc("empty"),
    locator: (sel: string) => {
      if (sel.includes("data-codex-composer")) return makeLoc("composer");
      if (sel.includes("builtin:codex")) return makeLoc("codexItem");
      return makeLoc("sidebar");
    },
    keyboard: {
      press: async () => {
        menuOpen = false;
      },
    },
  } as unknown as Page;
  await enterChatGptCodexMode(page);
  assert.equal(itemClickCalls, 2);
  assert.equal(composerVisible, true);
});

test("selectChatGptCodexPicker toggles overlapping unified picker out of Effort View to switch model and effort", async () => {
  const makeOverlappingFixture = (autoReturnToEffort: boolean) => `<!doctype html>
      <div contenteditable="true" role="textbox" data-codex-composer="true" style="min-height:20px"></div>
      <button id="model" data-codex-intelligence-trigger="true" aria-haspopup="menu" aria-controls="models" aria-expanded="false" onclick="toggleMenu()">
        <span class="ModelPickerTriggerModelGroup-fixture" id="triggerLabel">GPT-6.2 Sol Light</span>
      </button>
      <div id="models" role="menu" hidden>
        <button id="viewToggle" data-model-picker-view-toggle="true" onclick="toggleView()">
          <span id="toggleText">GPT-6.2 Sol\nLight</span>
        </button>
        <div role="menuitem" tabindex="-1" aria-label="Power" data-reasoning-slider="true" id="powerRow" style="min-height:20px">
          <div role="slider" id="slider" aria-valuemin="0" aria-valuemax="3" aria-valuenow="0" style="min-height:10px"></div>
          <span role="status" id="effortStatus"></span>
        </div>
        <div id="modelRowsPanel">
          <button role="menuitemradio" id="optSol" aria-checked="true" onclick="chooseModel('GPT-6.2 Sol')">GPT-6.2 Sol</button>
          <button role="menuitemradio" id="optAstra" aria-checked="false" onclick="chooseModel('GPT-6.2 Astra')">GPT-6.2 Astra</button>
          <button role="menuitemradio" id="optTerra" aria-checked="false" onclick="chooseModel('GPT-6.1 Terra')">GPT-6.1 Terra</button>
        </div>
      </div>
      <script>
        const labels = ["Light", "Standard", "Extended", "Max"];
        let currentModel = "GPT-6.2 Sol";
        let currentEffort = 0;
        let modelsView = false;
        const autoReturnToEffort = ${autoReturnToEffort};
        function sync() {
          const effortLabel = labels[currentEffort];
          triggerLabel.textContent = currentModel + " " + effortLabel;
          toggleText.textContent = currentModel + "\\n" + effortLabel;
          slider.setAttribute("aria-valuenow", String(currentEffort));
          effortStatus.textContent = currentModel + " " + effortLabel + ", " + (currentEffort + 1) + " of 4.";
          optSol.setAttribute("aria-checked", String(currentModel === "GPT-6.2 Sol"));
          optAstra.setAttribute("aria-checked", String(currentModel === "GPT-6.2 Astra"));
          optTerra.setAttribute("aria-checked", String(currentModel === "GPT-6.1 Terra"));
          if (modelsView) {
            powerRow.setAttribute("aria-disabled", "true");
          } else {
            powerRow.removeAttribute("aria-disabled");
          }
        }
        sync();
        function toggleMenu() {
          models.hidden = !models.hidden;
          model.setAttribute("aria-expanded", String(!models.hidden));
          if (!models.hidden) {
            modelsView = false;
            sync();
          }
        }
        function toggleView() {
          modelsView = !modelsView;
          sync();
        }
        function chooseModel(name) {
          // Real overlapping menu only processes model selection after entering Models View.
          if (!modelsView) return;
          currentModel = name;
          currentEffort = 0;
          if (autoReturnToEffort) modelsView = false;
          sync();
        }
        powerRow.addEventListener("keydown", (event) => {
          if (modelsView) return;
          if (event.key === "ArrowRight") {
            currentEffort = Math.min(3, currentEffort + 1);
            sync();
          } else if (event.key === "ArrowLeft") {
            currentEffort = Math.max(0, currentEffort - 1);
            sync();
          }
        });
        document.addEventListener("keydown", (event) => {
          if (event.key === "Escape") {
            models.hidden = true;
            model.setAttribute("aria-expanded", "false");
          }
        });
      </script>`;

  await withSliderPage(makeOverlappingFixture(true), async (page) => {
    await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "medium" });
    assert.match((await page.locator("#triggerLabel").innerText()).trim(), /^GPT-6\.2 Astra/);
    assert.equal(await page.locator("#optAstra").getAttribute("aria-checked"), "true");
    assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "1");
    assert.match(await page.locator("#effortStatus").innerText(), /GPT-6\.2 Astra Standard/);
  });

  await withSliderPage(makeOverlappingFixture(false), async (page) => {
    await selectChatGptCodexPicker(page, { modelId: "gpt-6.2-astra", effort: "high" });
    assert.match((await page.locator("#triggerLabel").innerText()).trim(), /^GPT-6\.2 Astra/);
    assert.equal(await page.locator("#optAstra").getAttribute("aria-checked"), "true");
    assert.equal(await page.locator("#slider").getAttribute("aria-valuenow"), "2");
    assert.match(await page.locator("#effortStatus").innerText(), /GPT-6\.2 Astra Extended/);
  });
});

test("enterChatGptCodexMode falls back to Enter and dispatchEvent when Codex item click times out while menu stays open", async () => {
  for (const mode of ["enter", "dispatch"] as const) {
    let composerVisible = false;
    let menuOpen = false;
    let itemClickCalls = 0;
    let pressCalls = 0;
    let dispatchCalls = 0;

    const makeLoc = (kind: string): Locator => {
      const loc = {
        filter: () => loc,
        and: () => loc,
        or: () => loc,
        first: () => loc,
        locator: (sel: string) => {
          if (sel.includes("builtin:codex")) return makeLoc("codexItem");
          if (sel.includes("explore") || sel.includes("more")) return makeLoc("trigger");
          if (sel.includes("data-codex-composer")) return makeLoc("composer");
          return makeLoc("other");
        },
        getByRole: (_role: string, opts?: { name?: RegExp }) => {
          if (opts?.name?.test("explore")) return makeLoc("exploreTrigger");
          return makeLoc("empty");
        },
        count: async () => {
          if (kind === "composer") return composerVisible ? 1 : 0;
          if (kind === "codexItem") return menuOpen ? 1 : 0;
          if (kind === "exploreTrigger") return 1;
          return 0;
        },
        click: async () => {
          if (kind === "exploreTrigger") {
            menuOpen = true;
            return;
          }
          if (kind === "codexItem") {
            itemClickCalls += 1;
            if (itemClickCalls === 1) {
              throw Object.assign(new Error("Timeout"), { name: "TimeoutError" });
            }
            throw new Error(
              "Should have recovered via Enter / dispatchEvent instead of retrying click"
            );
          }
        },
        press: async (_key: string) => {
          if (kind === "codexItem") {
            pressCalls += 1;
            if (mode === "enter") {
              menuOpen = false;
              composerVisible = true;
            }
          }
        },
        dispatchEvent: async (type: string) => {
          if (kind === "codexItem" && type === "click") {
            dispatchCalls += 1;
            if (mode === "dispatch") {
              menuOpen = false;
              composerVisible = true;
            }
          }
        },
      } as unknown as Locator;
      return loc;
    };

    const page = {
      url: () => "https://chatgpt.com/",
      isClosed: () => false,
      getByRole: () => makeLoc("empty"),
      locator: (sel: string) => {
        if (sel.includes("data-codex-composer")) return makeLoc("composer");
        if (sel.includes("builtin:codex")) return makeLoc("codexItem");
        return makeLoc("sidebar");
      },
      keyboard: {
        press: async () => {
          menuOpen = false;
        },
      },
    } as unknown as Page;

    await enterChatGptCodexMode(page);
    assert.equal(itemClickCalls, 1, `${mode}: click should happen once`);
    assert.equal(pressCalls, 1, `${mode}: Enter fallback should happen once`);
    assert.equal(
      dispatchCalls,
      mode === "dispatch" ? 1 : 0,
      `${mode}: dispatchEvent fallback expectation`
    );
    assert.equal(composerVisible, true, `${mode}: composer should become visible`);
  }
});
