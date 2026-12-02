import type { Locator, Page } from "playwright-core";

import { readGeminiBrowserCookies, withGeminiTaskCookiePage } from "../../executors/gemini-web.ts";
import { sanitizeErrorMessage } from "../../utils/errorSanitization.ts";
import {
  isLegacySessWebAccountCredential,
  isWebAccountCredential,
  WEB_ACCOUNT_MIGRATION_MESSAGE,
} from "../../utils/webAccountCredentials.ts";
import {
  assertGeminiTaskPageSignedIn,
  assertWebAccountPageSignedIn,
  WebAccountLoginError,
  withWebAccountPage,
} from "../../utils/webAccountLogin.ts";
import { resolvePlaywrightProxy } from "../browserPool.ts";
import { throttleQuotaFetch } from "../quotaFetchThrottle.ts";
import type { UsageQuota } from "./quota.ts";

const GEMINI_URL = "https://gemini.google.com/app";
const GEMINI_USAGE_URL = "https://gemini.google.com/usage";
const SETTINGS = /^settings(?:\s*(?:&|and)\s*help)?$/i;
const SETTINGS_PAGE = /^settings$/i;
const USAGE_SECTION = /^usage(?: limits?)?$/i;
const DURATION = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const PLAN =
  /^(?:(?:your|current)\s+plan\s*:?\s*)?(Google AI (?:Ultra|Pro|Plus)|(?:Google AI )?Free(?: plan)?)$/im;
const PERIOD =
  /(?:^|\n)\s*(?:current\s+)?(5[ -]hour|five[ -]hour|weekly)(?:\s+(?:usage|limit|window))*\b/gi;

export function parseGeminiTaskUsage(surface: string, now = Date.now()) {
  const text = surface.replace(/\u00a0/g, " ");
  const plan = text.match(PLAN)?.[1];
  const periods = [...text.matchAll(PERIOD)];
  const quotas: Record<string, UsageQuota> = {};
  for (const [index, period] of periods.entries()) {
    const details = text.slice(period.index + period[0].length, periods[index + 1]?.index);
    const fraction = details.match(/(?<![\d.-])(\d{1,3}(?:\.\d+)?)\s*%\s*(used|left|remaining)\b/i);
    if (!fraction || Number(fraction[1]) > 100) continue;
    const value = Number(fraction[1]);
    const used = fraction[2].toLowerCase() === "used" ? value : 100 - value;
    const delay = details.match(/\b(?:resets?|refresh(?:es)?) in\s+((?:\d+\s*[dhms]\s*)+)/i)?.[1];
    let elapsed = 0;
    for (const [, count, unit] of delay?.matchAll(/(\d+)\s*([dhms])/gi) ?? []) {
      elapsed += Number(count) * DURATION[unit.toLowerCase() as keyof typeof DURATION];
    }
    const weekly = period[1].toLowerCase() === "weekly";
    quotas[weekly ? "weekly" : "five_hour"] = {
      displayName: weekly ? "Weekly limit" : "5-hour limit",
      used,
      total: 100,
      remaining: 100 - used,
      remainingPercentage: 100 - used,
      fractionReported: true,
      isPercentageOnly: true,
      unlimited: false,
      resetAt: delay && elapsed <= 14 * DURATION.d ? new Date(now + elapsed).toISOString() : null,
    };
  }
  return { ...(plan ? { plan } : {}), quotas };
}

function visibleSettingsNavigation(scope: Page | Locator, name: RegExp) {
  return scope
    .getByRole("menuitem", { name })
    .or(scope.getByRole("button", { name }))
    .or(scope.getByRole("link", { name }))
    .or(scope.getByRole("tab", { name }))
    .filter({ visible: true });
}

export async function readGeminiTaskUsage(page: Page, managedAccount = false) {
  const navigation = { waitUntil: "domcontentloaded", timeout: 20_000 } as const;
  const assertSignedIn = () =>
    managedAccount
      ? assertWebAccountPageSignedIn(page, "gemini-web-task")
      : assertGeminiTaskPageSignedIn(page);
  const title = page
    .getByRole("heading", { name: USAGE_SECTION })
    .filter({ visible: true })
    .first();
  const direct = await page.goto(GEMINI_USAGE_URL, navigation).catch(() => null);
  if (direct) {
    await assertSignedIn();
    if (direct.status() === 403) {
      throw new Error("Gemini denied access to the Usage page.");
    }
    if (direct.ok() && /^\/usage\/?$/.test(new URL(page.url()).pathname)) {
      const loaded = await title.waitFor({ state: "visible", timeout: 8_000 }).then(
        () => true,
        () => false
      );
      await assertSignedIn();
      if (loaded) return await readGeminiUsagePanel(title);
    }
  }

  await page.goto(GEMINI_URL, navigation);
  await assertSignedIn();

  let step = "open Settings";
  try {
    const settings = page.getByRole("button", { name: SETTINGS }).filter({ visible: true }).first();
    await settings.click({ timeout: 8_000 });
    step = "open Usage Limits from Settings";
    const usage = visibleSettingsNavigation(page, USAGE_SECTION);
    const settingsPage = visibleSettingsNavigation(page.getByRole("menu"), SETTINGS_PAGE);
    await usage.or(settingsPage).first().waitFor({ state: "visible", timeout: 8_000 });

    // Some layouts link to Usage Limits inside the Settings page rather than the initial menu.
    if (!(await usage.count())) {
      step = "open the Settings page";
      await settingsPage.first().click({ timeout: 8_000 });
      await assertGeminiTaskPageSignedIn(page);
      step = "open Usage Limits on the Settings page";
    }
    await usage.first().click({ timeout: 8_000 });
    step = "load the Usage Limits panel";
    await title.waitFor({ state: "visible", timeout: 8_000 });
  } catch (error) {
    // The app can hydrate a sign-in prompt or redirect while a locator is waiting.
    await assertGeminiTaskPageSignedIn(page).catch((cause: unknown) => {
      if (cause instanceof WebAccountLoginError) throw cause;
    });
    throw new Error(`Could not ${step}.`, { cause: error });
  }
  await assertGeminiTaskPageSignedIn(page);
  return await readGeminiUsagePanel(title);
}

async function readGeminiUsagePanel(title: Locator) {
  const surface = await title.evaluate((node) => {
    const panel = node.closest<HTMLElement>('dialog, [role="dialog"], main, [role="main"]');
    return (panel ?? node.parentElement?.parentElement)?.innerText ?? "";
  });
  const usage = parseGeminiTaskUsage(surface);
  return Object.keys(usage.quotas).length
    ? usage
    : { ...usage, message: "Gemini Usage Limits did not report any remaining percentages." };
}

type Connection = {
  id?: string;
  apiKey?: string;
  providerSpecificData?: Record<string, unknown>;
};

export async function getGeminiWebTaskUsage(connection: Connection) {
  const credential = connection.apiKey;
  if (isLegacySessWebAccountCredential("gemini-web-task", credential)) {
    return { message: WEB_ACCOUNT_MIGRATION_MESSAGE };
  }
  try {
    if (isWebAccountCredential(credential)) {
      await throttleQuotaFetch();
      return await withWebAccountPage(
        "gemini-web-task",
        connection.id || "",
        credential,
        { proxy: await resolvePlaywrightProxy("gemini-web") },
        (page) => readGeminiTaskUsage(page, true)
      );
    }

    const cookies = readGeminiBrowserCookies(connection);
    if (!cookies.length) {
      return {
        message:
          "Gemini Task quota requires an account login or an explicit __Secure-1PSID cookie.",
      };
    }
    await throttleQuotaFetch();
    return await withGeminiTaskCookiePage(cookies, (page) => readGeminiTaskUsage(page));
  } catch (error) {
    return {
      message: `Could not read Gemini Task usage: ${sanitizeErrorMessage(error instanceof Error ? error.message : error)}`,
    };
  }
}
