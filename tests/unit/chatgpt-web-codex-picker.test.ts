import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
          ["gpt-6.2-astra", ["high", "xhigh"]],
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
