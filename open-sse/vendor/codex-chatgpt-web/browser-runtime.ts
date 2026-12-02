import type { Browser, LaunchOptions } from "playwright-core";

import { ensureVirtualDisplay } from "../../services/virtualDisplay.ts";
import { loadPatchright } from "../../utils/optionalPatchright.ts";
import { ChatGptBrowserLaunchError } from "./adapters/chatgpt-web/adapter-error";
import { cdpConnectOptions } from "./cdp-auth";

interface ManagedChatGptBrowserConfig {
  cdpEndpoint?: string;
  chromeExecutablePath?: string;
  headed: boolean;
}

export async function openManagedChatGptBrowser(
  config: ManagedChatGptBrowserConfig,
  options: Pick<LaunchOptions, "args" | "ignoreDefaultArgs"> = {}
): Promise<Browser> {
  const { chromium } = await loadPatchright();
  if (config.cdpEndpoint) {
    return chromium.connectOverCDP(config.cdpEndpoint, cdpConnectOptions());
  }

  try {
    const display = config.headed ? await ensureVirtualDisplay() : undefined;
    return await chromium.launch({
      ...options,
      executablePath: config.chromeExecutablePath,
      headless: !config.headed,
      // Use Chromium rather than a separate headless-shell binary in browser packs.
      ...(!config.chromeExecutablePath ? { channel: "chromium" } : {}),
      ...(display ? { env: { ...process.env, DISPLAY: display } } : {}),
    });
  } catch (error) {
    throw new ChatGptBrowserLaunchError(error);
  }
}
