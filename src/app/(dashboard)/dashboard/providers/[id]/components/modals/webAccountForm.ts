import {
  classifyWebAccountCredential,
  type WebAccountProvider,
} from "@omniroute/open-sse/utils/webAccountCredentials.ts";

export const emptyWebAccount = { account: "", password: "", totpSeed: "" };
export type WebAccountForm = typeof emptyWebAccount;

export function webAccountFormHasInput(fields: WebAccountForm) {
  return Boolean(fields.account || fields.password || fields.totpSeed);
}

export function webAccountFormComplete(provider: WebAccountProvider, fields: WebAccountForm) {
  return Boolean(
    fields.account.trim() &&
    fields.password &&
    (provider !== "chatgpt-web-codex" || fields.totpSeed.trim())
  );
}

export function encodeWebAccountForm(provider: WebAccountProvider, fields: WebAccountForm) {
  const { account, password, totpSeed } = fields;
  return classifyWebAccountCredential(
    provider,
    "login:" + JSON.stringify({ account, password, ...(totpSeed.trim() ? { totpSeed } : {}) })
  ).value;
}

export function encodeCodexCookieField(credential: string) {
  if (credential.startsWith("{")) return credential; // Preserve browser storage-state exports.
  return JSON.stringify({ version: 1, cookie: credential.replace(/^cookie\s*:\s*/i, "") });
}

export function parseWebAccountBulk(provider: WebAccountProvider, input: string) {
  const entries: { line: number; name: string; apiKey: string }[] = [];
  const invalid: number[] = [];
  for (const [index, text] of input.split(/\r?\n/).entries()) {
    if (!text.trim()) continue;
    const line = index + 1;
    const separator = text.indexOf("|");
    const name = text.slice(0, separator).trim();
    const rest = text.slice(separator + 1);
    try {
      if (separator <= 0 || !name || /[@{}":`]/.test(name)) throw new Error();
      // JSON is required when field delimiters are part of a password.
      if (/^\s*(?:["'`]\s*)?login:/i.test(rest)) {
        const credential = classifyWebAccountCredential(provider, rest);
        if (credential.kind !== "login") throw new Error();
        entries.push({ line, name, apiKey: credential.value });
      } else {
        const fields = rest.split("|");
        if (fields.length < 2 || fields.length > 3) throw new Error();
        const [account, password, totpSeed = ""] = fields;
        const form = { account, password, totpSeed };
        if (!webAccountFormComplete(provider, form) || (fields.length === 3 && !totpSeed.trim())) {
          throw new Error();
        }
        entries.push({ line, name, apiKey: encodeWebAccountForm(provider, form) });
      }
    } catch {
      invalid.push(line);
    }
  }
  return { entries, invalid };
}
