import type { RegistryEntry } from "../../shared.ts";

export const chatgpt_web_codexProvider: RegistryEntry = {
  id: "chatgpt-web-codex",
  alias: "cgpt-codex",
  format: "openai-responses",
  executor: "chatgpt-web-codex",
  baseUrl: "https://chatgpt.com",
  reasoningTransport: "opaque",
  authType: "apikey",
  authHeader: "cookie",
  forceStream: true,
  // Model IDs and effort levels are discovered from each signed-in Codex web picker.
  models: [],
};
