import { z } from "zod";

export const WEB_ACCOUNT_LOGIN_PREFIX = "login:";
export const INVALID_WEB_ACCOUNT_CREDENTIAL =
  "Enter login: followed by JSON with an email account, password, and Base32 totpSeed (required for ChatGPT).";
export const WEB_ACCOUNT_MIGRATION_MESSAGE =
  "This provider uses OmniRoute-managed sign-in. Replace the Sess credential with a login: account credential.";

const webAccountCredentialsSchema = z.strictObject({
  account: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
  password: z.string().min(1).max(1024),
  totpSeed: z
    .string()
    .max(256)
    .transform((seed) => seed.replace(/\s+/g, "").replace(/=+$/, "").toUpperCase())
    .pipe(z.string().regex(/^[A-Z2-7]{16,128}$/))
    .optional(),
});

export type WebAccountCredentials = z.infer<typeof webAccountCredentialsSchema>;
export type WebAccountProvider = "chatgpt-web-codex" | "gemini-web-task";

export function isWebAccountProvider(provider: unknown): provider is WebAccountProvider {
  return provider === "chatgpt-web-codex" || provider === "gemini-web-task";
}

export function isLegacySessWebAccountCredential(provider: unknown, credential: unknown): boolean {
  return (
    isWebAccountProvider(provider) &&
    typeof credential === "string" &&
    credential.startsWith("sess:")
  );
}

export function isWebAccountCredential(value: unknown): value is `login:${string}` {
  return typeof value === "string" && value.startsWith(WEB_ACCOUNT_LOGIN_PREFIX);
}

export function decodeWebAccountCredentials(credential: string): WebAccountCredentials {
  try {
    const parsed: unknown = JSON.parse(credential.slice(WEB_ACCOUNT_LOGIN_PREFIX.length));
    if (isWebAccountCredential(credential)) return webAccountCredentialsSchema.parse(parsed);
  } catch {
    // Keep validation errors free of credential values.
  }
  throw new Error(
    "Enter login: followed by JSON with an email account, password, and Base32 totpSeed."
  );
}

export function normalizeWebAccountCredential(credential: string): string {
  return WEB_ACCOUNT_LOGIN_PREFIX + JSON.stringify(decodeWebAccountCredentials(credential));
}

function unwrapCredential(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 1 && /^["'`]/.test(trimmed) && trimmed.at(-1) === trimmed[0]
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

export function classifyWebAccountCredential(
  provider: WebAccountProvider,
  value: string
): { kind: "login" | "cookie"; value: string } {
  const input = unwrapCredential(value);
  if (isLegacySessWebAccountCredential(provider, input)) {
    throw new Error(WEB_ACCOUNT_MIGRATION_MESSAGE);
  }
  if (/^login:/i.test(input)) {
    try {
      const decoded = decodeWebAccountCredentials(WEB_ACCOUNT_LOGIN_PREFIX + input.slice(6).trim());
      if (provider !== "chatgpt-web-codex" || decoded.totpSeed) {
        return { kind: "login", value: WEB_ACCOUNT_LOGIN_PREFIX + JSON.stringify(decoded) };
      }
    } catch {
      // A malformed login never falls through to a cookie parser.
    }
    throw new Error(INVALID_WEB_ACCOUNT_CREDENTIAL);
  }
  const bare = unwrapCredential(input.replace(/^cookie\s*:\s*/i, ""));
  if (
    !bare ||
    /^[^\s@;=]+@[^\s@;=]+\.[^\s@;=]+$/.test(bare) ||
    /^login:/i.test(bare) ||
    (/^\s*[{[]/.test(bare) && /"(?:account|email|password|totpSeed)"\s*:/i.test(bare))
  ) {
    throw new Error(INVALID_WEB_ACCOUNT_CREDENTIAL);
  }
  return { kind: "cookie", value: input };
}

export function requireWebAccountCookie(provider: WebAccountProvider, input: string): string {
  const classified = classifyWebAccountCredential(provider, input);
  if (classified.kind !== "cookie") throw new Error(INVALID_WEB_ACCOUNT_CREDENTIAL);
  return classified.value;
}
