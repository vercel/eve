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

type VercelApiFailureKind = "not-found" | "forbidden" | "retryable" | "failed";

function classifyApiCode(code: string): VercelApiFailureKind | undefined {
  if (code === "404" || code === "not_found") return "not-found";
  if (/^(403|forbidden|not_authorized|team_unauthorized|sso|saml)$/.test(code)) return "forbidden";
  if (
    /^(429|500|502|503|504|rate_limit(?:ed)?|too_many_requests|bad_gateway|service_unavailable|gateway_timeout|etimedout|econnreset|eai_again|enotfound)$/.test(
      code,
    )
  ) {
    return "retryable";
  }
  return undefined;
}

export function classifyVercelApiFailure(failure: VercelCaptureFailure): VercelApiFailureKind {
  if (failure.errno === "ENOENT" || failure.errno === "ABORT_ERR") return "failed";
  if (failure.code === null && /timed out/i.test(failure.message)) return "retryable";
  const error = apiErrorFromStdout(failure.stdout);
  const text = `${error?.message ?? ""}\n${failure.stderr}`.toLowerCase();
  const structured = classifyApiCode(String(error?.code ?? "").toLowerCase());
  if (structured !== undefined) return structured;
  const diagnostic =
    /\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?)[: ]+([45]\d{2})\b|\(([45]\d{2})\)|^[\t ]*(?:error:[\t ]*)?([45]\d{2}|[a-z]+(?:_[a-z]+)+)(?=[\s:]|[.!]?(?:$|\s))/gm;
  for (const [, status, parenthesized, leading] of text.matchAll(diagnostic)) {
    const kind = classifyApiCode(status ?? parenthesized ?? leading ?? "");
    if (kind !== undefined) return kind;
  }
  if (text.includes("not found")) return "not-found";
  if (/(?:^|[\s(])(?:forbidden|sso|saml|not authorized)(?=[\s:)]|[.!]?(?:$|\s))/.test(text)) {
    return "forbidden";
  }
  if (
    /\b(?:too many requests|rate limit|timed out)\b|(?:^|[\s[(])(?:etimedout|econnreset|eai_again|enotfound)(?=[\s:\])]|$)/.test(
      text,
    )
  ) {
    return "retryable";
  }
  return "failed";
}

export function isNotFoundApiFailure(failure: VercelCaptureFailure): boolean {
  return classifyVercelApiFailure(failure) === "not-found";
}

export function isForbiddenApiFailure(failure: VercelCaptureFailure): boolean {
  return classifyVercelApiFailure(failure) === "forbidden";
}
