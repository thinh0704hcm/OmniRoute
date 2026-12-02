import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { packInstallDir } from "./optionalPacks.ts";

// Only the Playwright-compatible Chromium client crosses this boundary. Its inferred types
// differ from the separately pinned Playwright release used by the rest of OmniRoute.
type ChromiumDriver = Pick<typeof import("playwright-core"), "chromium">;

export async function loadPatchright(): Promise<ChromiumDriver> {
  const root = packInstallDir("browser-runtime");
  if (existsSync(join(root, "node_modules", "patchright", "package.json"))) {
    return createRequire(join(root, "package.json"))("patchright") as ChromiumDriver;
  }
  try {
    return (await import("patchright")) as unknown as ChromiumDriver;
  } catch (error) {
    if (
      error instanceof Error &&
      /Cannot find (?:package|module) ['"]patchright['"]|Failed to load external module patchright:/.test(
        error.message
      )
    ) {
      throw new Error(
        "Patchright is missing. Install or update the browser-runtime optional pack."
      );
    }
    throw error;
  }
}
