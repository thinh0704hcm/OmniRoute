export const CHATGPT_WEB_CODEX_CONNECTOR_NAME = "OmniRoute Codex v2";
export const CHATGPT_WEB_CODEX_PROVIDER_ID = "chatgpt-web-codex";
export const CHATGPT_WEB_CODEX_ALIAS = "cgpt-codex";
export const CHATGPT_WEB_CODEX_MODEL_PREFIX = `${CHATGPT_WEB_CODEX_PROVIDER_ID}/`;

export function isChatGptWebCodexModel(model: unknown): boolean {
  return (
    typeof model === "string" &&
    (model.startsWith(CHATGPT_WEB_CODEX_MODEL_PREFIX) ||
      model.startsWith(`${CHATGPT_WEB_CODEX_ALIAS}/`))
  );
}

export function chatGptWebCodexRuntimeHeaded(): boolean {
  return process.env.CHATGPT_WEB_CODEX_HEADLESS?.trim() !== "1";
}
