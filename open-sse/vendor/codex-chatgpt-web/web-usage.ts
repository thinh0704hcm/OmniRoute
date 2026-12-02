import type { Page } from "playwright-core";

export const CHATGPT_WEB_USAGE_URL = "https://chatgpt.com/settings/usage?tab=overview";

const WINDOW_LABELS = [
  ["five_hour", "5-hour limit"],
  ["weekly", "Weekly limit"],
] as const;

const durationScaleMs = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

function readResetAt(text: string, nowMs: number): string | null {
  // Text can concatenate the reset label and the percentage, e.g. "4h 37m63% left".
  const duration = text.match(/\bResets in\s+((?:\d+\s*[dhms]\s*)+)/i)?.[1];
  if (!duration) return null;
  let elapsedMs = 0;
  for (const [, value, unit] of duration.matchAll(/(\d+)\s*([dhms])/gi)) {
    elapsedMs +=
      Number(value) * durationScaleMs[unit.toLowerCase() as keyof typeof durationScaleMs];
  }
  return Number.isSafeInteger(elapsedMs) && elapsedMs <= 14 * durationScaleMs.d
    ? new Date(nowMs + elapsedMs).toISOString()
    : null;
}

export function parseChatGptWebUsage(text: string, nowMs = Date.now()) {
  const overview = text.replace(/\s+/g, " ").trim();
  const planSection = overview.match(/\bYour plan\b([\s\S]*?)(?=\bPlan limits\b|$)/i)?.[1];
  const plan = planSection?.match(
    /\bChatGPT\s+(Pro Lite|Enterprise|Business|Education|Edu|Plus|Pro|Free|Go)\b/i
  )?.[0];
  const limits = overview.match(
    /\bPlan limits\b([\s\S]*?)(?=\bUsage limit resets\b|\bCredit usage history\b|$)/i
  )?.[1];
  const quotas = Object.fromEntries(
    WINDOW_LABELS.flatMap(([key, label], index) => {
      const start = limits?.toLowerCase().indexOf(label.toLowerCase()) ?? -1;
      if (start < 0 || !limits) return [];
      const nextLabel = WINDOW_LABELS[index + 1]?.[1];
      const end = nextLabel ? limits.toLowerCase().indexOf(nextLabel.toLowerCase(), start + 1) : -1;
      const window = limits.slice(start + label.length, end < 0 ? undefined : end);
      const match = window.match(/(?<![-\d.])(\d+(?:\.\d+)?)\s*%\s*(?:left|remaining)\b/i);
      if (!match) return [];
      const remaining = Number(match[1]);
      if (remaining < 0 || remaining > 100) return [];
      return [
        [
          key,
          {
            displayName: label,
            used: 100 - remaining,
            total: 100,
            remaining,
            remainingPercentage: remaining,
            isPercentageOnly: true,
            fractionReported: true,
            resetAt: readResetAt(window, nowMs),
            unlimited: false,
          },
        ],
      ] as const;
    })
  );
  const credits = overview.match(/\b([\d,]+(?:\.\d+)?)\s+credits remaining\b/i)?.[1];
  return {
    ...(plan ? { plan } : {}),
    quotas,
    ...(credits === undefined ? {} : { creditsRemaining: Number(credits.replaceAll(",", "")) }),
  };
}

export async function readChatGptWebUsage(page: Page) {
  await page.goto(CHATGPT_WEB_USAGE_URL, { waitUntil: "domcontentloaded", timeout: 25_000 });
  const url = new URL(page.url());
  if (
    url.origin !== "https://chatgpt.com" ||
    url.pathname.replace(/\/$/, "") !== "/settings/usage"
  ) {
    throw new Error("ChatGPT did not open the signed-in Usage overview.");
  }
  await page
    .getByRole("heading", { name: "Usage", exact: true })
    .first()
    .waitFor({ state: "visible", timeout: 12_000 });
  await page
    .getByText("Plan limits", { exact: true })
    .first()
    .waitFor({ state: "visible", timeout: 12_000 })
    .catch(() => {});
  return parseChatGptWebUsage(await page.locator("body").innerText({ timeout: 8_000 }));
}
