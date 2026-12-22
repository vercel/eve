import type { ModelErrorsPort } from "#context/core-host.js";
import {
  hasUnsupportedProviderToolMessage,
  isRetryableStatus,
  RETRYABLE_TYPE_RE,
  TERMINAL_TYPE_RE,
} from "#execution/model-port/call/errors.js";
import type {
  ErrorLink,
  ErrorSignals,
  SemanticErrorSummary,
} from "#execution/model-port/semantic-errors/index.js";
import { extractWorkflowStreamWriteErrorDetails } from "#harness/workflow-stream-error.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";

const RESPONSE_BODY_SNIPPET_LIMIT = 1_000;
const API_ERROR_SUMMARY_LIMIT = 800;
const UNINFORMATIVE_MESSAGES = new Set([
  "[object Object]",
  "AI_APICallError",
  "Bad Request",
  "Internal Server Error",
]);

interface ModelCallErrorSignals {
  readonly apiCallError: boolean;
  readonly apiErrorMessage?: string;
  readonly gatewayName?: string;
  readonly gatewayType?: string;
  readonly generationId?: string;
  readonly responseBodySnippet?: string;
  readonly statusCode?: number;
  readonly upstreamMessage?: string;
  readonly upstreamStatusCode?: number;
  readonly upstreamType?: string;
}

const DETAIL_KEYS = [
  "apiErrorMessage",
  "gatewayName",
  "gatewayType",
  "statusCode",
  "generationId",
  "upstreamStatusCode",
  "upstreamType",
  "upstreamMessage",
  "responseBodySnippet",
] as const satisfies readonly (keyof ModelCallErrorSignals)[];

const isTransientHttpStatus = (s: number | undefined) =>
  s === 408 || s === 429 || (s !== undefined && s >= 500);
const str = (v: unknown, k: string): string | undefined =>
  isObject(v) && typeof v[k] === "string" && v[k].length > 0 ? v[k] : undefined;
const obj = (v: unknown, k: string): Record<string, unknown> | undefined =>
  isObject(v) && isObject(v[k]) ? v[k] : undefined;
const trunc = (v: string, max: number) =>
  v.length <= max ? v : `${v.slice(0, max)}...<truncated>`;
const isInformative = (m: string) => {
  const n = m.trim();
  return n.length > 0 && !UNINFORMATIVE_MESSAGES.has(n);
};

function firstInformative(messages: readonly (string | undefined)[]): string | undefined {
  for (const m of messages) {
    if (m !== undefined && isInformative(m)) return trunc(m, API_ERROR_SUMMARY_LIMIT);
  }
  return undefined;
}

function appendNestedMessages(out: string[], v: unknown): void {
  if (typeof v === "string") {
    if (v.length > 0) out.push(v);
    return;
  }
  if (!isObject(v)) return;
  for (const k of ["message", "error", "description", "error_description"]) {
    const f = str(v, k);
    if (f !== undefined) out.push(f);
  }
  appendNestedMessages(out, v.error);
}

function nestedApiMessages(v: unknown): readonly string[] {
  if (!isObject(v)) return [];
  const out: string[] = [];
  for (const k of ["message", "error_description"]) {
    const f = str(v, k);
    if (f !== undefined) out.push(f);
  }
  appendNestedMessages(out, v.error);
  appendNestedMessages(out, v.code);
  return out;
}

function readUpstreamBody(link: ErrorLink | undefined) {
  for (const body of link?.bodies ?? []) {
    if (!isObject(body)) continue;
    const error = obj(body, "error");
    const generationId = str(body, "generationId");
    const message = str(error, "message") ?? str(body, "message");
    const type = str(error, "type") ?? str(body, "type");
    const apiErrorMessage = firstInformative([
      message,
      ...nestedApiMessages(error),
      ...nestedApiMessages(body),
    ]);
    if (message || type || generationId || apiErrorMessage) {
      return { apiErrorMessage, generationId, message, type };
    }
  }
  return undefined;
}

const gatewayModelAttempts = (body: unknown): readonly unknown[] => {
  const routing = obj(obj(obj(body, "providerMetadata"), "gateway"), "routing");
  return Array.isArray(routing?.modelAttempts) ? routing.modelAttempts : [];
};
const providerAttemptsOf = (attempt: unknown): readonly unknown[] =>
  isObject(attempt) && Array.isArray(attempt.providerAttempts) ? attempt.providerAttempts : [];

function hasTransientGatewayFallbackRejection(body: unknown): boolean {
  let sawTransient = false;
  let sawRejection = false;
  for (const modelAttempt of gatewayModelAttempts(body)) {
    for (const attempt of providerAttemptsOf(modelAttempt)) {
      if (!isObject(attempt)) continue;
      if (typeof attempt.statusCode === "number" && isRetryableStatus(attempt.statusCode)) {
        sawTransient = true;
      }
      const msg = str(attempt, "error") ?? str(attempt.error, "message");
      if (
        msg !== undefined &&
        (/Invalid encrypted_content in \w+ block/i.test(msg) ||
          hasUnsupportedProviderToolMessage(msg))
      ) {
        sawRejection = true;
      }
      if (sawTransient && sawRejection) return true;
    }
  }
  return false;
}

function readMaskedByokFailure(signals: ErrorSignals) {
  for (const link of signals.chain) {
    for (const body of link.bodies ?? []) {
      const attempts = providerAttemptsOf(gatewayModelAttempts(body).at(-1));
      if (attempts.length < 2) continue;
      const last = attempts.at(-1);
      const provider = str(last, "provider");
      if (
        !isObject(last) ||
        last.success !== false ||
        last.credentialType !== "system" ||
        !provider
      ) {
        continue;
      }
      for (let i = attempts.length - 2; i >= 0; i -= 1) {
        const a = attempts[i];
        if (
          isObject(a) &&
          a.success === false &&
          a.credentialType === "byok" &&
          a.provider === provider
        ) {
          const status = typeof a.statusCode === "number" ? a.statusCode : undefined;
          return {
            message: str(a, "error")?.trim() || undefined,
            transient:
              status === undefined ||
              !Number.isFinite(status) ||
              status <= 0 ||
              isRetryableStatus(status),
          };
        }
      }
    }
  }
  return undefined;
}

function extractUpstreamRejection(
  s: ModelCallErrorSignals,
  maskedMessage?: string,
): { readonly message: string; readonly name: string } | null {
  const isGateway = s.gatewayName !== undefined || s.gatewayType !== undefined;
  const name = isGateway ? "AI Gateway model request rejected" : "Model provider API error";
  if (maskedMessage !== undefined)
    return { message: trunc(maskedMessage, API_ERROR_SUMMARY_LIMIT), name };
  const status = s.statusCode ?? s.upstreamStatusCode;
  if (isTransientHttpStatus(status)) return null;
  if (s.apiErrorMessage !== undefined) return { message: s.apiErrorMessage, name };
  if (s.statusCode === 400 && isGateway) {
    return {
      message: "AI Gateway rejected the model request before the agent produced a response.",
      name: "AI Gateway model request rejected",
    };
  }
  if (!s.apiCallError) return null;
  const body = s.responseBodySnippet;
  const type = s.upstreamType && isInformative(s.upstreamType) ? s.upstreamType : undefined;
  if (status === undefined && body === undefined && type === undefined) return null;
  const qualifiers = [status !== undefined ? `HTTP ${status}` : undefined, type]
    .filter((p): p is string => p !== undefined)
    .join(", ");
  const prefix = qualifiers
    ? `Model provider API request failed (${qualifiers})`
    : "Model provider API request failed";
  return { message: body === undefined ? `${prefix}.` : `${prefix}: ${body}`, name };
}

function describeGatewayFailure(signals: ErrorSignals, _known: SemanticErrorSummary | null) {
  const gwLink = signals.chain.find(
    (l) =>
      l.name?.startsWith("Gateway") ||
      l.ownType?.endsWith("_error") ||
      l.ownType === "rate_limit_exceeded",
  );
  const upLink = signals.chain.find(
    (l) =>
      l.name === "AI_APICallError" ||
      l.responseBody !== undefined ||
      !!l.bodies?.length ||
      l.hasRequestBody === true,
  );
  const upBody = readUpstreamBody(upLink);
  const s: ModelCallErrorSignals = {
    apiCallError: upLink !== undefined,
    apiErrorMessage: upBody?.apiErrorMessage ?? firstInformative([upLink?.message]),
    gatewayName: gwLink?.name,
    gatewayType: gwLink?.ownType,
    generationId: gwLink?.generationId ?? upBody?.generationId,
    responseBodySnippet:
      upLink?.responseBody === undefined
        ? undefined
        : trunc(upLink.responseBody, RESPONSE_BODY_SNIPPET_LIMIT),
    statusCode:
      gwLink?.statusCode ??
      upLink?.statusCode ??
      signals.chain.find((l) => l.statusCode !== undefined)?.statusCode,
    upstreamMessage: upBody?.message,
    upstreamStatusCode: upLink?.statusCode,
    upstreamType: upBody?.type,
  };
  const maskedByok = readMaskedByokFailure(signals);
  const details: Record<string, JsonValue> = {};
  for (const key of DETAIL_KEYS) {
    const v = s[key];
    if ((typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v))) {
      details[key] = v;
    }
  }
  return {
    details,
    gatewayTerminal:
      (s.upstreamType !== undefined && TERMINAL_TYPE_RE.test(s.upstreamType)) ||
      s.gatewayType === "invalid_request_error" ||
      s.gatewayName === "GatewayInvalidRequestError",
    maskedByok,
    rejection: extractUpstreamRejection(s, maskedByok?.message),
    retryableGatewayType:
      (s.upstreamType !== undefined && RETRYABLE_TYPE_RE.test(s.upstreamType)) ||
      (s.statusCode === 400 &&
        signals.chain.some((l) => l.bodies?.some(hasTransientGatewayFallbackRejection))),
  };
}

export const eveModelErrorsPort: ModelErrorsPort = {
  describeGatewayFailure,
  extractWorkflowStreamWriteDetails: extractWorkflowStreamWriteErrorDetails,
};
