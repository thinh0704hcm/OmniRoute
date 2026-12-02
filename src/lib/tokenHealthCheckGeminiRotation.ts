import { updateProviderConnection } from "@/lib/db/providers";
import { resolveGuardedProxyConfig } from "@/lib/tokenHealthCheckProxyGuard";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { isWebAccountCredential } from "@omniroute/open-sse/utils/webAccountCredentials.ts";

/**
 * Idle cookie rotation for cookie-backed Gemini Web connections.
 *
 * The executor already persists __Secure-1PSID* cookies Google rotates during a
 * request (#7676), but a connection nobody uses keeps its __Secure-1PSIDTS frozen
 * until Google stops accepting it. Browsers keep the session alive by calling
 * RotateCookies periodically; this leaf does the same from the health sweep for
 * connections that have been idle for a full interval.
 *
 * A rotation result never changes the connection state: expiry detection stays
 * the job of the session probe that runs after it.
 */

export const GEMINI_ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";
export const GEMINI_ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]';

const ROTATING_PROVIDERS = new Set(["gemini-web", "gemini-web-task"]);
const DEFAULT_INTERVAL_MIN = 1440;
const REQUEST_TIMEOUT_MS = 5000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface GeminiRotationConnection {
  id: string;
  provider?: string | null;
  apiKey?: string | null;
  providerSpecificData?: unknown;
  lastUsedAt?: string | null;
}

type LogFn = (...msg: unknown[]) => void;

export function geminiCookieRotationIntervalMs(): number {
  const minutes = Number(process.env.OMNIROUTE_GEMINI_COOKIE_ROTATION_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_INTERVAL_MIN) * 60_000;
}

function readCookie(cookie: string, name: string): string | null {
  for (const part of cookie.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

/** New __Secure-1PSIDTS value from the RotateCookies Set-Cookie lines, if any. */
export function readRotatedPsidts(setCookies: string[]): string | null {
  for (const line of setCookies) {
    const value = readCookie(line.split(";")[0], "__Secure-1PSIDTS");
    if (value) return value;
  }
  return null;
}

function withPsidts(cookie: string, psidts: string): string {
  const pairs = cookie
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  let replaced = false;
  const merged = pairs.map((pair) => {
    if (pair.slice(0, pair.indexOf("=")).trim() !== "__Secure-1PSIDTS") return pair;
    replaced = true;
    return `__Secure-1PSIDTS=${psidts}`;
  });
  if (!replaced) merged.push(`__Secure-1PSIDTS=${psidts}`);
  return merged.join("; ");
}

function plainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function timeMs(value: unknown): number {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Rotate an idle Gemini cookie connection. Returns the new cookie string when
 * Google issued a new __Secure-1PSIDTS (already persisted), otherwise null.
 */
export async function rotateGeminiCookieIfIdle(params: {
  conn: GeminiRotationConnection;
  now: string;
  logWarn: LogFn;
  logPrefix: string;
  intervalMs?: number;
  fetchFn?: typeof fetch;
  persistFn?: typeof updateProviderConnection;
  resolveProxyFn?: typeof resolveGuardedProxyConfig;
  runInProxyFn?: <T>(proxyConfig: unknown, fn: () => Promise<T>) => Promise<T>;
}): Promise<string | null> {
  const { conn, now, logWarn, logPrefix } = params;
  if (!ROTATING_PROVIDERS.has(String(conn?.provider || "").toLowerCase())) return null;

  const credential = typeof conn.apiKey === "string" ? conn.apiKey.trim() : "";
  if (!credential || isWebAccountCredential(credential)) return null;
  const cookie = credential.replace(/^cookie\s*:\s*/i, "");
  const psid = readCookie(cookie, "__Secure-1PSID");
  if (!psid) return null;

  const psd = plainRecord(conn.providerSpecificData);
  const interval = params.intervalMs ?? geminiCookieRotationIntervalMs();
  const lastActivity = Math.max(timeMs(conn.lastUsedAt), timeMs(psd.lastCookieRotationAt));
  if (lastActivity > 0 && Date.parse(now) - lastActivity < interval) return null;

  const resolveProxy = params.resolveProxyFn || resolveGuardedProxyConfig;
  const { proxyConfig, blocked } = await resolveProxy(conn.id, String(conn.provider));
  if (blocked) {
    logWarn(`${logPrefix} #13470 proxy-pool guard: skipping Gemini cookie rotation for ${conn.id}`);
    return null;
  }

  const psidts = readCookie(cookie, "__Secure-1PSIDTS");
  const fetchFn = params.fetchFn || fetch;
  const runInProxy =
    params.runInProxyFn ||
    (<T>(config: unknown, fn: () => Promise<T>) => runWithProxyContext(config, fn) as Promise<T>);
  const persist = params.persistFn || updateProviderConnection;
  const stamped = { ...psd, lastCookieRotationAt: now };

  let rotated: string | null = null;
  try {
    const res = await runInProxy(proxyConfig, () =>
      fetchFn(GEMINI_ROTATE_COOKIES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          Cookie: [`__Secure-1PSID=${psid}`, psidts ? `__Secure-1PSIDTS=${psidts}` : ""]
            .filter(Boolean)
            .join("; "),
        },
        body: GEMINI_ROTATE_COOKIES_BODY,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    );
    if (res.status === 200) {
      const next = readRotatedPsidts(res.headers.getSetCookie?.() ?? []);
      if (next && next !== psidts) rotated = withPsidts(cookie, next);
    } else {
      logWarn(`${logPrefix} gemini cookie rotation for ${conn.id} returned HTTP ${res.status}`);
    }
  } catch (err) {
    logWarn(
      `${logPrefix} gemini cookie rotation for ${conn.id} failed: ${
        err instanceof Error ? err.name : "error"
      }`
    );
  }

  await persist(
    conn.id,
    rotated ? { apiKey: rotated, providerSpecificData: stamped } : { providerSpecificData: stamped }
  );
  return rotated;
}
