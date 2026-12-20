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
import {
  createModelCallError,
  isModelCallError,
  type ModelCallError,
  type ModelErrorReason,
} from "#shared/model-error.js";
import { definedFields } from "#shared/objects.js";
import { resolveFrameworkToolFromUpstreamType } from "#shared/web-search.js";

export const CONTEXT_OVERFLOW_RE =
  /prompt is too long|exceed context limit|input is too long|maximum context length|exceeds the context window|input token count.*exceeds the maximum/i;
export const IMAGE_REJECTION_RE =
  /image\s+dimensions?\s+exceed|at\s+most\s+\d+\s+image\s+blocks?|too\s+many\s+images?\b|maximum\s+(?:number\s+of\s+)?images?\b|image\s+exceeds\s+\d+(?:\.\d+)?\s*(?:[KM]i?B|bytes?)\s+maximum|could\s+not\s+process\s+image|image\s+is\s+corrupt|invalid[\s_]image|unsupported[\s_]image|image_too_large|image_parse_error/i;
const REFUSAL_CODE_RE = /^(?:(?:cyber|bio)_policy|invalid_prompt|content_filter)$/;
export const RETRYABLE_TYPE_RE = /^(?:(?:overloaded|timeout)_error|rate_limit_exceeded)$/;
export const TERMINAL_TYPE_RE = /^(?:(?:authentication|invalid_request)_error|model_not_found)$/;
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

export const hasUnsupportedProviderToolMessage = (text: string): boolean =>
  UNSUPPORTED_WEB_SEARCH_RE.test(text) || UNSUPPORTED_TOOL_PATTERNS.some((re) => re.test(text));

export interface UpstreamRejectionSummary {
  readonly message: string;
  readonly name: string;
}

function readModelSignals(signals: ErrorSignals) {
  let apiErrorMessage: string | undefined;
  let generationId: string | undefined;
  let responseBodySnippet: string | undefined;
  let statusCode: number | undefined;
  let upstreamType: string | undefined;
  let ownType: string | undefined;
  for (const l of signals.chain) {
    statusCode ??= l.statusCode;
    generationId ??=
      l.generationId ??
      (
        l.bodies?.find((b) => isObject(b) && typeof b.generationId === "string") as
          | { readonly generationId: string }
          | undefined
      )?.generationId;
    upstreamType ??= l.type;
    ownType ??= l.ownType;
    apiErrorMessage ??= l.bodyMessage;
    responseBodySnippet ??= l.responseBody?.slice(0, 1_000);
  }
  upstreamType ??= ownType;
  return { apiErrorMessage, generationId, responseBodySnippet, statusCode, upstreamType };
}

export const isRetryableStatus = (s: number | undefined): boolean =>
  s === 408 || s === 409 || s === 429 || (s !== undefined && s >= 500);
const linkText = (l: ErrorLink) => `${l.message} ${l.bodyMessage ?? ""}`;
const isOverflow = (s: ErrorSignals) =>
  s.chain.some(
    (l) =>
      l.code === "context_length_exceeded" ||
      ((l.statusCode === 400 || l.statusCode === 413) && CONTEXT_OVERFLOW_RE.test(linkText(l))),
  );
const isImageRejection = (s: ErrorSignals) =>
  s.chain.some(
    (l) =>
      (l.statusCode === 400 || l.statusCode === 413 || l.statusCode === 422) &&
      IMAGE_REJECTION_RE.test(linkText(l)),
  );
const isRefused = (s: ErrorSignals, summary: SemanticErrorSummary | null) =>
  summary?.tags.includes("refused") === true ||
  s.chain.some(
    (l) =>
      l.name === "ContentFilteredModelResponseError" ||
      (l.code !== undefined && REFUSAL_CODE_RE.test(l.code)),
  );
const isAmbiguousGatewayBadRequest = (s: ErrorSignals, status: number | undefined) => {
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

const gwOf = (s: ErrorSignals, known: SemanticErrorSummary | null, port?: ModelErrorsPort) =>
  port?.describeGatewayFailure?.(s, known);

export function describeModelCallError(error: unknown, modelErrors?: ModelErrorsPort) {
  const signals = extractErrorSignals(error);
  const known = summarizeKnownErrorSignals(signals);
  const gw = gwOf(signals, known, modelErrors);
  const summary = gw?.maskedByok?.message === undefined ? known : null;
  const rejection =
    summary === null ? (gw ? (gw.rejection ?? null) : coreRejection(signals)) : null;
  return {
    message: summary?.message ?? rejection?.message ?? toErrorMessage(error),
    refused: gw?.maskedByok?.transient !== true && isRefused(signals, known),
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
    } else if (Array.isArray(v)) v.forEach(scan);
    else if (isObject(v)) Object.values(v).forEach(scan);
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
): { readonly maxAllowed?: number; readonly rejected: true } | undefined {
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

export const isNoOutputGeneratedError = (error: unknown): boolean =>
  extractErrorSignals(error).chain.some((l) => l.name === "AI_NoOutputGeneratedError");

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

export const rejectsCredential = (error: unknown): boolean =>
  readModelSignals(extractErrorSignals(error)).statusCode === 401;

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
      reason: definedFields({ finishReason: error.finishReason, kind: "empty_response" as const }),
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
  const unsupportedTools = [
    ...new Set(
      extractUnsupportedProviderToolTypes(error)
        .map(resolveFrameworkToolFromUpstreamType)
        .filter((n): n is NonNullable<typeof n> => n !== null),
    ),
  ];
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
  ) => ({
    class: cls,
    reason: (kind !== "request_rejected"
      ? definedFields({ kind, status: withStatus ? status : undefined })
      : definedFields({
          imageRejected:
            summary?.id === "model-image-rejected" || isImageRejection(signals)
              ? (true as const)
              : undefined,
          kind,
          maxOutputTokensLimit: extractMaxOutputTokensRejection(error)?.maxAllowed,
          status,
          unsupportedTools: unsupportedTools.length ? unsupportedTools : undefined,
        })) as ModelErrorReason,
    retryable: cls === "retry",
  });

  if (gw?.maskedByok?.transient) return out("retry", "transient");
  if (summary?.id === "model-context-overflow" || isOverflow(signals)) {
    return out("recoverable", "context_overflow", false);
  }
  if (isRefused(signals, summary)) return out("recoverable", "content_filtered", false);
  if (
    hasTag("recoverable") ||
    isImageRejection(signals) ||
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
    return {
      class: "retry",
      reason: definedFields({
        kind: "rate_limit" as const,
        retryAfterMs: extractRetryAfterMs(error),
        status,
      }),
      retryable: true,
    };
  }
  if (
    gw?.gatewayTerminal ||
    (upstreamType !== undefined && TERMINAL_TYPE_RE.test(upstreamType)) ||
    summary?.id === "model-capability-unsupported"
  ) {
    return out("terminal", "request_rejected");
  }
  if (
    hasTag("transient") ||
    signals.chain.some(
      (l) =>
        l.isRetryable === true ||
        (l.code !== undefined && TRANSIENT_NETWORK_CODE_RE.test(l.code)) ||
        TRANSIENT_NETWORK_MSG_RE.test(l.message.trim()),
    ) ||
    signals.chain[0]?.name === "AI_TypeValidationError" ||
    gw?.retryableGatewayType ||
    (upstreamType !== undefined && RETRYABLE_TYPE_RE.test(upstreamType)) ||
    isRetryableStatus(status)
  ) {
    return out("retry", "transient");
  }
  if (status === 402 || isAmbiguousGatewayBadRequest(signals, status)) {
    return out("recoverable", "request_rejected");
  }
  if ((status !== undefined && status >= 400 && status < 500) || unsupportedTools.length > 0) {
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
  return summarizeKnownErrorSignals(s)?.id === "model-context-overflow" || isOverflow(s);
}

export function isImageRejectionError(error: unknown): boolean {
  if (isModelCallError(error)) {
    return error.reason.kind === "request_rejected" && error.reason.imageRejected === true;
  }
  const s = extractErrorSignals(error);
  return summarizeKnownErrorSignals(s)?.id === "model-image-rejected" || isImageRejection(s);
}

export function toModelCallError(error: unknown, modelErrors?: ModelErrorsPort): ModelCallError {
  if (isModelCallError(error)) return error;
  for (const link of walkCauseChain(error)) {
    if (isObject(link) && link.name === "AI_NoSuchProviderReferenceError") {
      const ref = isObject(link.reference) ? link.reference : {};
      const available = Object.keys(ref)
        .filter((k) => typeof ref[k] === "string" && ref[k].length > 0)
        .sort();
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
