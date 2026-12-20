import type { ModelErrorsPort } from "#context/core-host.js";
import {
  extractErrorSignals,
  summarizeKnownErrorSignals,
  type ErrorLink,
  type ErrorSignals,
  type SemanticErrorSummary,
} from "#execution/model-port/semantic-errors/index.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import {
  isScopedAuthorizationRequiredError,
  type ScopedAuthorization,
  type ScopedAuthorizationRequiredError,
} from "#shared/authorization-errors.js";
import { toError, toErrorMessage, walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { resolveFrameworkToolFromUpstreamType } from "#shared/web-search.js";
import {
  createModelCallError,
  isModelCallError,
  type ModelCallError,
  type ModelErrorReason,
} from "#shared/model-error.js";

const CONTEXT_OVERFLOW_RE =
  /prompt is too long|exceed context limit|input is too long|maximum context length|exceeds the context window|input token count.*exceeds the maximum/i;
const IMAGE_REJECTION_RE =
  /image\s+dimensions?\s+exceed|at\s+most\s+\d+\s+image\s+blocks?|too\s+many\s+images?\b|maximum\s+(?:number\s+of\s+)?images?\b|image\s+exceeds\s+\d+(?:\.\d+)?\s*(?:[KM]i?B|bytes?)\s+maximum|could\s+not\s+process\s+image|image\s+is\s+corrupt|invalid[\s_]image|unsupported[\s_]image|image_too_large|image_parse_error/i;
const REFUSAL_CODES = /*#__PURE__*/ new Set([
  "cyber_policy",
  "bio_policy",
  "invalid_prompt",
  "content_filter",
]);
const RETRYABLE_TYPES = /*#__PURE__*/ new Set([
  "overloaded_error",
  "rate_limit_exceeded",
  "timeout_error",
]);
const TERMINAL_TYPES = /*#__PURE__*/ new Set([
  "authentication_error",
  "invalid_request_error",
  "model_not_found",
]);
const TRANSIENT_NETWORK_CODE_RE =
  /^(?:E(?:CONN(?:REFUSED|RESET)|AI_AGAIN|NOTFOUND|PIPE|TIMEDOUT)|UND_ERR_(?:BODY_TIMEOUT|CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET))$/;
const TRANSIENT_NETWORK_MSG_RE = /^(?:fetch failed|socket hang up|terminated)$/;
const UNSUPPORTED_TOOL_PATTERNS = [
  /tool type ['"]([\w.-]+)['"] is not supported/i,
  /Input tag ['"]([\w.-]+)['"] found using ['"]type['"] does not match/i,
  /Invalid value: ['"]([\w.-]+)['"]/i,
];
const UNSUPPORTED_WEB_SEARCH_RE =
  /web search is not supported for this request|Invalid encrypted_content in (?:web_)?search_result block/i;

export function hasUnsupportedProviderToolMessage(text: string): boolean {
  return (
    UNSUPPORTED_WEB_SEARCH_RE.test(text) || UNSUPPORTED_TOOL_PATTERNS.some((re) => re.test(text))
  );
}

export interface UpstreamRejectionSummary {
  readonly name: string;
  readonly message: string;
}

interface ModelSignals {
  readonly apiErrorMessage?: string;
  readonly generationId?: string;
  readonly responseBodySnippet?: string;
  readonly statusCode?: number;
  readonly upstreamType?: string;
}

function readModelSignals(signals: ErrorSignals): ModelSignals {
  let statusCode: number | undefined;
  let upstreamType: string | undefined;
  let apiErrorMessage: string | undefined;
  let generationId: string | undefined;
  let ownType: string | undefined;
  let responseBodySnippet: string | undefined;
  for (const link of signals.chain) {
    statusCode ??= link.statusCode;
    generationId ??=
      link.generationId ??
      (
        link.bodies?.find((b) => isObject(b) && typeof b.generationId === "string") as
          | { readonly generationId: string }
          | undefined
      )?.generationId;
    upstreamType ??= link.type;
    ownType ??= link.ownType;
    apiErrorMessage ??= link.bodyMessage;
    responseBodySnippet ??= link.responseBody?.slice(0, 1_000);
  }
  upstreamType ??= ownType;
  return { apiErrorMessage, generationId, responseBodySnippet, statusCode, upstreamType };
}

const isRetryableStatus = (s: number | undefined) =>
  s === 408 || s === 409 || s === 429 || (s !== undefined && s >= 500);
const linkText = (l: ErrorLink) => `${l.message} ${l.bodyMessage ?? ""}`;
const isOverflowSignals = (s: ErrorSignals) =>
  s.chain.some(
    (l) =>
      l.code === "context_length_exceeded" ||
      ((l.statusCode === 400 || l.statusCode === 413) && CONTEXT_OVERFLOW_RE.test(linkText(l))),
  );
const isImageRejectionSignals = (s: ErrorSignals) =>
  s.chain.some(
    (l) =>
      (l.statusCode === 400 || l.statusCode === 413 || l.statusCode === 422) &&
      IMAGE_REJECTION_RE.test(linkText(l)),
  );
const isRefusedSignals = (s: ErrorSignals, summary: SemanticErrorSummary | null) =>
  summary?.tags.includes("refused") === true ||
  s.chain.some(
    (l) =>
      l.name === "ContentFilteredModelResponseError" ||
      (l.code !== undefined && REFUSAL_CODES.has(l.code)),
  );
const isTransientNetworkSignals = (s: ErrorSignals) =>
  s.chain.some(
    (l) =>
      (l.code !== undefined && TRANSIENT_NETWORK_CODE_RE.test(l.code)) ||
      TRANSIENT_NETWORK_MSG_RE.test(l.message.trim()),
  );
const isAmbiguousGatewayBadRequestSignals = (s: ErrorSignals, status: number | undefined) => {
  if (status !== 400) return false;
  const g = s.chain.find(
    (l) =>
      l.name?.startsWith("Gateway") ||
      l.ownType?.endsWith("_error") ||
      l.ownType === "rate_limit_exceeded",
  );
  if (g?.name !== "GatewayInternalServerError" && g?.ownType !== "internal_server_error")
    return false;
  const u = s.chain.find(
    (l) =>
      l.name === "AI_APICallError" ||
      l.responseBody !== undefined ||
      !!l.bodies?.length ||
      l.hasRequestBody,
  );
  return !u?.type || u.type === "internal_server_error";
};

function coreRejection(signals: ErrorSignals): UpstreamRejectionSummary | null {
  const m = readModelSignals(signals);
  return m.apiErrorMessage && !isRetryableStatus(m.statusCode)
    ? { message: m.apiErrorMessage.slice(0, 800), name: "Model provider API error" }
    : null;
}

const gwOf = (
  signals: ErrorSignals,
  known: SemanticErrorSummary | null,
  modelErrors?: ModelErrorsPort,
) => modelErrors?.describeGatewayFailure?.(signals, known);

export function describeModelCallError(
  error: unknown,
  modelErrors?: ModelErrorsPort,
): {
  readonly message: string;
  readonly refused: boolean;
  readonly rejection: UpstreamRejectionSummary | null;
  readonly summary: SemanticErrorSummary | null;
} {
  const signals = extractErrorSignals(error);
  const known = summarizeKnownErrorSignals(signals);
  const gw = gwOf(signals, known, modelErrors);
  const summary = gw?.maskedByok?.message === undefined ? known : null;
  const rejection =
    summary === null ? (gw ? (gw.rejection ?? null) : coreRejection(signals)) : null;
  return {
    message: summary?.message ?? rejection?.message ?? toErrorMessage(error),
    refused: gw?.maskedByok?.transient !== true && isRefusedSignals(signals, known),
    rejection,
    summary,
  };
}

export function extractUpstreamRejectionMessage(
  error: unknown,
  modelErrors?: ModelErrorsPort,
): UpstreamRejectionSummary | null {
  const signals = extractErrorSignals(error);
  const gw = gwOf(signals, null, modelErrors);
  return gw ? (gw.rejection ?? null) : coreRejection(signals);
}

export function extractUnsupportedProviderToolTypes(error: unknown): readonly string[] {
  const found = new Set<string>();
  const scan = (v: unknown): void => {
    if (typeof v === "string") {
      for (const re of UNSUPPORTED_TOOL_PATTERNS) {
        const hit = re.exec(v)?.[1];
        if (hit) found.add(hit);
      }
      if (UNSUPPORTED_WEB_SEARCH_RE.test(v)) found.add("web_search");
    } else if (Array.isArray(v)) {
      v.forEach(scan);
    } else if (isObject(v)) {
      Object.values(v).forEach(scan);
    }
  };
  for (const l of extractErrorSignals(error).chain)
    scan(l.bodies?.length ? l.bodies : l.responseBody);
  return [...found];
}

export function extractModelCallErrorDetails(
  error: unknown,
  modelErrors?: ModelErrorsPort,
): JsonObject {
  const signals = extractErrorSignals(error);
  const gw = gwOf(signals, null, modelErrors);
  const details: Record<string, JsonValue> = {};
  for (const c of walkCauseChain(error)) {
    if (c instanceof ContentFilteredModelResponseError) {
      details.finishReason = "content-filter";
      if (c.generationId !== undefined) details.generationId = c.generationId;
      break;
    }
  }
  if (gw?.details) return Object.assign(details, gw.details);
  for (const [k, v] of Object.entries(readModelSignals(signals))) {
    if ((typeof v === "string" && v) || (typeof v === "number" && Number.isFinite(v)))
      details[k] = v;
  }
  return details;
}

export function extractMaxOutputTokensRejection(
  error: unknown,
): { readonly rejected: true; readonly maxAllowed?: number } | undefined {
  const m = readModelSignals(extractErrorSignals(error));
  if (m.statusCode !== 400 && m.statusCode !== 422) return undefined;
  const text = [
    error instanceof Error ? error.message : "",
    m.apiErrorMessage,
    m.responseBodySnippet,
  ]
    .filter(Boolean)
    .join(" ");
  if (
    !/\b(?:max_tokens|max_completion_tokens|max_output_tokens|maxOutputTokens|output tokens?)\b/i.test(
      text,
    )
  ) {
    return undefined;
  }
  const hit =
    /(?:<=|>|maximum(?:\s+of)?|at most|limit(?:\s+of)?|cannot exceed|must be less than or equal to|max(?:imum)?\s+value\s+is|up to)\s*([0-9,]+)/i.exec(
      text,
    )?.[1];
  const parsed = hit ? Number(hit.replaceAll(",", "")) : Number.NaN;
  return {
    rejected: true,
    ...(Number.isInteger(parsed) && parsed >= 256 && { maxAllowed: parsed }),
  };
}

export class EmptyModelResponseError extends Error {
  readonly finishReason?: string;
  readonly reasoningTail?: string;
  constructor(options?: { cause?: unknown; finishReason?: string; reasoningTail?: string }) {
    super("The model did not return a response. Please try again.", options);
    this.name = "EmptyModelResponseError";
    this.finishReason = options?.finishReason;
    this.reasoningTail = options?.reasoningTail;
  }
}

export class ModelStreamStalledError extends Error {
  readonly isRetryable = true;
  constructor(options: { cause: unknown }) {
    super("The model stopped responding. Please try again.", options);
    this.name = "ModelStreamStalledError";
  }
}

export class ContentFilteredModelResponseError extends Error {
  readonly generationId?: string;
  constructor(generationId?: string) {
    super("The model provider filtered this response.");
    this.name = "ContentFilteredModelResponseError";
    this.generationId = generationId;
  }
}

export function normalizeModelStreamError(raw: unknown): Error {
  const error = toError(raw);
  if (error !== raw) Object.defineProperty(error, "cause", { configurable: true, value: raw });
  return error;
}

export function isNoOutputGeneratedError(error: unknown): boolean {
  return extractErrorSignals(error).chain.some((l) => l.name === "AI_NoOutputGeneratedError");
}

export type ModelCredentialFailureCode =
  | "MODEL_AUTHORIZATION_FAILED"
  | "MODEL_CREATE_FAILED"
  | "MODEL_CREDENTIAL_FAILED";

export class ModelCredentialFailure extends Error {
  readonly code: ModelCredentialFailureCode;
  readonly scoped: ScopedAuthorization;
  constructor(code: ModelCredentialFailureCode, scoped: ScopedAuthorization, cause: unknown) {
    super(`${code}: ${scoped.scope}`, { cause });
    this.name = "ModelCredentialFailure";
    this.code = code;
    this.scoped = scoped;
  }
}

export function credentialErrorIn(
  error: unknown,
): ModelCredentialFailure | ScopedAuthorizationRequiredError | undefined {
  for (const c of walkCauseChain(error)) {
    if (c instanceof ModelCredentialFailure || isScopedAuthorizationRequiredError(c)) return c;
  }
  return undefined;
}

export function rejectsCredential(error: unknown): boolean {
  return readModelSignals(extractErrorSignals(error)).statusCode === 401;
}

export function refusesOnlyTheCaller(error: unknown, perUserModel: boolean): boolean {
  const status = readModelSignals(extractErrorSignals(error)).statusCode;
  return perUserModel && status !== undefined && status >= 400 && status < 500;
}

function classifyReason(
  error: unknown,
  modelErrors?: ModelErrorsPort,
): {
  readonly class: "retry" | "recoverable" | "terminal";
  readonly reason: ModelErrorReason;
  readonly retryable: boolean;
} {
  if (error instanceof EmptyModelResponseError) {
    return {
      class: "recoverable",
      reason: {
        ...(error.finishReason !== undefined && { finishReason: error.finishReason }),
        kind: "empty_response",
      },
      retryable: true,
    };
  }
  if (isNoOutputGeneratedError(error)) {
    return { class: "recoverable", reason: { kind: "empty_response" }, retryable: true };
  }
  if (error instanceof ContentFilteredModelResponseError) {
    return { class: "recoverable", reason: { kind: "content_filtered" }, retryable: false };
  }

  const signals = extractErrorSignals(error);
  const summary = summarizeKnownErrorSignals(signals);
  const gw = gwOf(signals, summary, modelErrors);
  const { statusCode: status, upstreamType } = readModelSignals(signals);
  const hasTag = (tag: SemanticErrorSummary["tags"][number]) =>
    summary?.tags.includes(tag) === true;
  const out = (
    cls: "retry" | "recoverable" | "terminal",
    kind:
      | "auth"
      | "transient"
      | "request_rejected"
      | "unknown"
      | "context_overflow"
      | "content_filtered",
    withStatus = true,
  ) => {
    const rejectedExtras =
      kind === "request_rejected"
        ? (() => {
            const unsupportedTools = [
              ...new Set(
                extractUnsupportedProviderToolTypes(error)
                  .map((t) => resolveFrameworkToolFromUpstreamType(t))
                  .filter((t): t is string => t !== null),
              ),
            ];
            const maxOut = extractMaxOutputTokensRejection(error);
            return {
              ...(isImageRejectionSignals(signals) && { imageRejected: true as const }),
              ...(unsupportedTools.length > 0 && { unsupportedTools }),
              ...(maxOut?.maxAllowed !== undefined && { maxOutputTokensLimit: maxOut.maxAllowed }),
            };
          })()
        : undefined;
    return {
      class: cls,
      reason: {
        kind,
        ...(withStatus && status !== undefined && { status }),
        ...rejectedExtras,
      } as ModelErrorReason,
      retryable: cls === "retry",
    };
  };

  if (gw?.maskedByok?.transient) return out("retry", "transient");
  if (summary?.id === "model-context-overflow" || isOverflowSignals(signals)) {
    return out("recoverable", "context_overflow", false);
  }
  if (isRefusedSignals(signals, summary)) {
    return out("recoverable", "content_filtered", false);
  }
  if (
    hasTag("recoverable") ||
    isImageRejectionSignals(signals) ||
    signals.chain.some((l) =>
      /^Your credit balance is too low to access the Anthropic API(?:[.!]|$)/i.test(
        (l.bodyMessage ?? l.message).trim(),
      ),
    )
  ) {
    return out("recoverable", "request_rejected");
  }
  if (
    status === 401 ||
    status === 403 ||
    summary?.id === "model-provider-api-key-missing" ||
    upstreamType === "authentication_error" ||
    signals.chain.some((l) => l.name === "LoadAPIKeyError" || l.name === "AI_LoadAPIKeyError")
  ) {
    return out("terminal", "auth");
  }
  if (hasTag("config")) return out("terminal", "request_rejected");
  if (status === 429 || upstreamType === "rate_limit_exceeded") {
    const retryAfterMs = extractRetryAfterMs(error);
    return {
      class: "retry",
      reason: {
        kind: "rate_limit",
        ...(retryAfterMs !== undefined && { retryAfterMs }),
        ...(status !== undefined && { status }),
      },
      retryable: true,
    };
  }
  if (gw?.gatewayTerminal) {
    return out("terminal", "request_rejected");
  }
  if (
    hasTag("transient") ||
    isTransientNetworkSignals(signals) ||
    signals.chain.some((l) => l.isRetryable === true) ||
    signals.chain[0]?.name === "AI_TypeValidationError" ||
    gw?.retryableGatewayType ||
    (upstreamType !== undefined && RETRYABLE_TYPES.has(upstreamType))
  ) {
    return out("retry", "transient");
  }
  if (
    (upstreamType !== undefined && TERMINAL_TYPES.has(upstreamType)) ||
    summary?.id === "model-capability-unsupported"
  ) {
    return out("terminal", "request_rejected");
  }
  if (isRetryableStatus(status)) {
    return out("retry", "transient");
  }
  if (status === 402 || isAmbiguousGatewayBadRequestSignals(signals, status)) {
    return out("recoverable", "request_rejected");
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return out("terminal", "request_rejected");
  }
  return out("recoverable", "unknown");
}

export function classifyModelCallError(
  error: unknown,
  modelErrors?: ModelErrorsPort,
): "retry" | "recoverable" | "terminal" {
  if (isTurnCancellation(error) || credentialErrorIn(error) !== undefined) return "terminal";
  if (isModelCallError(error)) {
    if (error.cause !== undefined) return classifyModelCallError(error.cause, modelErrors);
    const { kind } = error.reason;
    return kind === "rate_limit" || kind === "transient"
      ? "retry"
      : kind === "auth" || kind === "request_rejected"
        ? "terminal"
        : "recoverable";
  }
  return classifyReason(error, modelErrors).class;
}

export function extractRetryAfterMs(error: unknown): number | undefined {
  if (isModelCallError(error) && error.reason.kind === "rate_limit") {
    return error.reason.retryAfterMs;
  }
  for (const c of walkCauseChain(error)) {
    if (!isObject(c) || !isObject(c.responseHeaders)) continue;
    let fallbackMs: number | undefined;
    for (const [k, raw] of Object.entries(c.responseHeaders)) {
      if (typeof raw !== "string") continue;
      const key = k.toLowerCase();
      const val = raw.trim();
      const num = Number(val);
      if (key === "retry-after-ms" && Number.isFinite(num) && num > 0) return num;
      if (key === "retry-after" && fallbackMs === undefined) {
        if (Number.isFinite(num) && num > 0) fallbackMs = Math.ceil(num * 1_000);
        else {
          const ts = Date.parse(val);
          if (Number.isFinite(ts) && ts > Date.now()) fallbackMs = ts - Date.now();
        }
      }
    }
    if (fallbackMs !== undefined) return fallbackMs;
  }
  return undefined;
}

export function isContextOverflowError(error: unknown): boolean {
  if (isModelCallError(error)) return error.reason.kind === "context_overflow";
  const s = extractErrorSignals(error);
  return summarizeKnownErrorSignals(s)?.id === "model-context-overflow" || isOverflowSignals(s);
}

export function isImageRejectionError(error: unknown): boolean {
  const s = extractErrorSignals(error);
  return summarizeKnownErrorSignals(s)?.id === "model-image-rejected" || isImageRejectionSignals(s);
}

export function toModelCallError(error: unknown, modelErrors?: ModelErrorsPort): ModelCallError {
  if (isModelCallError(error)) return error;
  for (const link of walkCauseChain(error)) {
    if (isObject(link) && link.name === "AI_NoSuchProviderReferenceError") {
      const available = isObject(link.reference)
        ? Object.keys(link.reference)
            .filter((k) => {
              const v = (link.reference as Record<string, unknown>)[k];
              return typeof v === "string" && v.length > 0;
            })
            .sort()
        : [];
      return createModelCallError({
        message: `Missing provider file reference for provider "${typeof link.provider === "string" ? link.provider : "unknown"}" (available providers: ${available.join(", ") || "none"}).`,
        reason: { kind: "request_rejected" },
        retryable: false,
      });
    }
  }
  const cause = toError(error);
  const { reason, retryable } = classifyReason(error, modelErrors);
  return createModelCallError({ cause, message: cause.message, reason, retryable });
}
