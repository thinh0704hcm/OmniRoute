import {
  readGeminiBrowserCookies,
  withGeminiTaskCookiePage,
} from "@omniroute/open-sse/executors/gemini-web.ts";
import {
  verifyGeminiTaskPage,
  WebAccountLoginError,
} from "@omniroute/open-sse/utils/webAccountLogin.ts";
import { toValidationErrorResult } from "./transport";

export async function validateGeminiWebTaskProvider({
  apiKey,
  providerSpecificData,
  allowLocalSpawn = true,
}: {
  apiKey?: string;
  providerSpecificData?: Record<string, unknown>;
  allowLocalSpawn?: boolean;
}) {
  if (!allowLocalSpawn) {
    return { valid: false, error: "Run this browser connection test from the OmniRoute host." };
  }
  const cookies = readGeminiBrowserCookies({ apiKey, providerSpecificData }, { allowBare: true });
  if (!cookies.length) {
    return {
      valid: false,
      statusCode: 401,
      error: "Gemini Task requires an account login or a fresh __Secure-1PSID cookie.",
    };
  }
  try {
    await withGeminiTaskCookiePage(cookies, verifyGeminiTaskPage);
    return { valid: true, error: null, providerSpecificData: { browserVerified: true } };
  } catch (error) {
    return {
      ...toValidationErrorResult(error),
      statusCode: error instanceof WebAccountLoginError ? 401 : 502,
    };
  }
}
