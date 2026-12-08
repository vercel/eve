import type { VercelCaptureFailure, VercelCaptureResult } from "#setup/primitives/index.js";
import { z } from "#compiled/zod/index.js";

const VercelApiErrorSchema = z.object({
  error: z
    .object({
      code: z.union([z.string(), z.number()]).optional(),
      message: z.string().optional(),
    })
    .optional(),
});

function apiErrorFromStdout(stdout: string) {
  try {
    const parsed = VercelApiErrorSchema.safeParse(JSON.parse(stdout));
    return parsed.success ? parsed.data.error : undefined;
  } catch {
    return undefined;
  }
}

function apiFailureText(failure: VercelCaptureFailure): string {
  const error = apiErrorFromStdout(failure.stdout);
  return `${String(error?.code ?? "")} ${error?.message ?? ""} ${failure.stderr}`.toLowerCase();
}

export function normalizeVercelApiResult(result: VercelCaptureResult): VercelCaptureResult {
  if (!result.ok) return result;
  const error = apiErrorFromStdout(result.stdout);
  if (error === undefined) return result;

  const detail = error.message ?? (error.code === undefined ? undefined : String(error.code));
  return {
    ok: false,
    failure: {
      stdout: result.stdout,
      stderr: "",
      message: `Vercel API request failed${detail === undefined ? "" : `: ${detail}`}.`,
    },
  };
}

export function isNotFoundApiFailure(failure: VercelCaptureFailure): boolean {
  return /(^|\W)(404|not_found)(\W|$)|not found/.test(apiFailureText(failure));
}

export function isForbiddenApiFailure(failure: VercelCaptureFailure): boolean {
  return /(^|\W)(403|forbidden|not_authorized|team_unauthorized|sso|saml)(\W|$)|not authorized/.test(
    apiFailureText(failure),
  );
}

export function isRetryableVercelApiFailure(failure: VercelCaptureFailure): boolean {
  if (
    failure.errno === "ABORT_ERR" ||
    failure.errno === "ENOENT" ||
    isNotFoundApiFailure(failure) ||
    isForbiddenApiFailure(failure)
  ) {
    return false;
  }
  if (failure.code === null && /timed out/i.test(failure.message)) {
    return true;
  }
  return /(^|\W)(429|rate_limit(?:ed)?|too_many_requests|500|502|503|504|bad_gateway|service_unavailable|gateway_timeout|etimedout|econnreset|eai_again|enotfound)(\W|$)|too many requests|rate limit|timed out/.test(
    apiFailureText(failure),
  );
}
