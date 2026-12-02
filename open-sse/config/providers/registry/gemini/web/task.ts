import type { RegistryEntry } from "../../../shared.ts";
import { gemini_webProvider } from "./index.ts";

export const gemini_web_taskProvider: RegistryEntry = {
  ...gemini_webProvider,
  id: "gemini-web-task",
  alias: "gweb-task",
  executor: "gemini-web-task",
  // Upstream's gemini-web catalog already lists the Gemini 4 models; task mode
  // only adds the 3.8 Flash fallback Gemini switches to under load.
  models: [
    ...gemini_webProvider.models,
    {
      id: "gemini-3.8-flash",
      name: "Gemini 3.8 Flash (Fallback)",
      toolCalling: false,
      supportsReasoning: false,
    },
  ],
};
