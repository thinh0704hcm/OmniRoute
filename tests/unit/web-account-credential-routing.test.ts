import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as credentials from "../../open-sse/utils/webAccountCredentials.ts";
import {
  connectionRuntimePaths,
  ensureConnectionStorageState,
} from "../../open-sse/executors/chatgpt-web-codex/storageState.ts";
import { decodeChatGptWebCodexSecrets } from "../../open-sse/executors/chatgpt-web-codex/credentials.ts";

const sample = { account: "fixture@example.invalid", password: 'quote" and slash\\' };
const raw = JSON.stringify(sample);
const provider = "gemini-web-task";

test("quoted case-insensitive login normalizes without changing password bytes", () => {
  const input = `\` LOGIN: ${raw} \``;
  const result = credentials.classifyWebAccountCredential(provider, input);
  assert.equal(result.kind, "login");
  assert.equal(result.value, `login:${raw}`);
  assert.ok(credentials.decodeWebAccountCredentials(result.value).password === sample.password);
});

test("misrouted login JSON and bare emails are rejected before writing browser state", (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-login-routing-"));
  const saved = process.env.CODEX_CHATGPT_WEB_HOME;
  process.env.CODEX_CHATGPT_WEB_HOME = root;
  t.after(() => {
    if (saved === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = saved;
    rmSync(root, { recursive: true, force: true });
  });
  for (const input of [raw, sample.account, "login:garbage", `cookie: ${raw}`]) {
    const rejected = { message: credentials.INVALID_WEB_ACCOUNT_CREDENTIAL };
    assert.throws(() => decodeChatGptWebCodexSecrets(input), rejected);
    assert.throws(() => ensureConnectionStorageState("fixture", input), rejected);
    assert.throws(() => credentials.classifyWebAccountCredential(provider, input), rejected);
  }
  assert.equal(existsSync(connectionRuntimePaths("fixture").root), false);
});

test("real cookie formats and storage state remain accepted", () => {
  const token = "fixture-bare-token";
  const storage = JSON.stringify({ cookies: [], origins: [] });
  for (const input of [token, storage, `__Secure-1PSID=${token}`]) {
    assert.deepEqual(credentials.classifyWebAccountCredential(provider, input), {
      kind: "cookie",
      value: input,
    });
  }
  assert.equal(decodeChatGptWebCodexSecrets(token).cookie, token);
  assert.deepEqual(decodeChatGptWebCodexSecrets(storage).storageState, {
    cookies: [],
    origins: [],
  });
});
