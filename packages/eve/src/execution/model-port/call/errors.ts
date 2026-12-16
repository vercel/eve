import {
  extractErrorSignals,
  summarizeKnownError,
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

const RESPONSE_BODY_SNIPPET_LIMIT = 1_000;
const API_ERROR_SUMMARY_LIMIT = 800;
const GATEWAY_MODEL_REQUEST_REJECTED_MESSAGE =
  "AI Gateway rejected the model request before the agent produced a response.";

const RETRYABLE_GATEWAY_TYPES = new Set([
  "overloaded_error",
  "rate_limit_exceeded",
  "timeout_error",
]);
const TERMINAL_GATEWAY_TYPES = new Set([
  "authentication_error",
  "invalid_request_error",
  "model_not_found",
]);
const UNINFORMATIVE_MESSAGES = new Set([
  "[object Object]",
  "AI_APICallError",
  "Bad Request",
  "Internal Server Error",
]);

const UNSUPPORTED_PROVIDER_TOOL_MATCHERS: readonly ((text: string) => string | undefined)[] = [
  (text) => /tool type ['"]([\w.-]+)['"] is not supported/i.exec(text)?.[1],
  (text) => /Input tag ['"]([\w.-]+)['"] found using ['"]type['"] does not match/i.exec(text)?.[1],
  (text) => /Invalid value: ['"]([\w.-]+)['"]/i.exec(text)?.[1],
  (text) => (/web search is not supported for this request/i.test(text) ? "web_search" : undefined),
  (text) =>
    /Invalid encrypted_content in (?:web_)?search_result block/i.test(text)
      ? "web_search"
      : undefined,
];

export interface UpstreamRejectionSummary {
  readonly name: string;
  readonly message: string;
}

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

function readMaskedByokFailure(signals: ErrorSignals) {
  for (const link of signals.chain) {
    for (const body of link.bodies ?? []) {
      const masked = readMaskedByokFailureFromBody(body);
      if (masked !== undefined) return masked;
    }
  }
  return undefined;
}

function readGatewayModelAttempts(body: unknown): readonly unknown[] {
  const routing = readObjectField(
    readObjectField(readObjectField(body, "providerMetadata"), "gateway"),
    "routing",
  );
  return Array.isArray(routing?.modelAttempts) ? routing.modelAttempts : [];
}

function readProviderAttempts(modelAttempt: unknown): readonly unknown[] {
  return isObject(modelAttempt) && Array.isArray(modelAttempt.providerAttempts)
    ? modelAttempt.providerAttempts
    : [];
}

function readMaskedByokFailureFromBody(body: unknown) {
  const providerAttempts = readProviderAttempts(readGatewayModelAttempts(body).at(-1));
  if (providerAttempts.length < 2) return undefined;

  const last = providerAttempts.at(-1);
  const provider = readStringField(last, "provider");
  if (!isObject(last) || last.success !== false || last.credentialType !== "system" || !provider) {
    return undefined;
  }

  for (let index = providerAttempts.length - 2; index >= 0; index -= 1) {
    const attempt = providerAttempts[index];
    if (
      isObject(attempt) &&
      attempt.success === false &&
      attempt.credentialType === "byok" &&
      attempt.provider === provider
    ) {
      const status = typeof attempt.statusCode === "number" ? attempt.statusCode : undefined;
      return {
        message: readStringField(attempt, "error")?.trim() || undefined,
        transient:
          status === undefined ||
          !Number.isFinite(status) ||
          status <= 0 ||
          isRetryableHttpStatus(status),
      };
    }
  }
  return undefined;
}

export function describeModelCallError(error: unknown): {
  readonly message: string;
  readonly refused: boolean;
  readonly rejection: UpstreamRejectionSummary | null;
  readonly summary: SemanticErrorSummary | null;
} {
  const signals = extractErrorSignals(error);
  const masked = readMaskedByokFailure(signals);
  const known = summarizeKnownErrorSignals(signals);
  const summary = masked?.message === undefined ? known : null;
  const rejection = summary === null ? extractUpstreamRejection(signals, masked?.message) : null;
  const message = summary?.message ?? rejection?.message ?? toErrorMessage(error);
  const refused = masked?.transient !== true && known?.tags.includes("refused") === true;
  return { message, refused, rejection, summary };
}

export function extractUpstreamRejectionMessage(error: unknown): UpstreamRejectionSummary | null {
  const signals = extractErrorSignals(error);
  return extractUpstreamRejection(signals, readMaskedByokFailure(signals)?.message);
}

function extractUpstreamRejection(
  signals: ErrorSignals,
  maskedMessage?: string,
): UpstreamRejectionSummary | null {
  const modelSignals = readModelCallSignals(signals);
  if (maskedMessage !== undefined) {
    return {
      name: upstreamRejectionName(modelSignals),
      message: truncateSnippet(maskedMessage, API_ERROR_SUMMARY_LIMIT),
    };
  }
  if (isTransientHttpStatus(modelSignals.statusCode ?? modelSignals.upstreamStatusCode)) {
    return null;
  }
  if (modelSignals.apiErrorMessage !== undefined) {
    return { name: upstreamRejectionName(modelSignals), message: modelSignals.apiErrorMessage };
  }
  if (modelSignals.statusCode === 400 && isGatewayErrorSignal(modelSignals)) {
    return {
      name: "AI Gateway model request rejected",
      message: GATEWAY_MODEL_REQUEST_REJECTED_MESSAGE,
    };
  }
  const fallback = formatApiCallErrorFallback(modelSignals);
  return fallback === undefined
    ? null
    : { name: upstreamRejectionName(modelSignals), message: fallback };
}

function upstreamRejectionName(signals: ModelCallErrorSignals): string {
  return isGatewayErrorSignal(signals)
    ? "AI Gateway model request rejected"
    : "Model provider API error";
}

function isTransientHttpStatus(status: number | undefined): boolean {
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function extractUnsupportedProviderToolTypes(error: unknown): readonly string[] {
  const found = new Set<string>();
  for (const link of extractErrorSignals(error).chain) {
    if (link.bodies !== undefined && link.bodies.length > 0) {
      for (const body of link.bodies) collectUnsupportedToolTypesFromValue(body, found);
    } else if (link.responseBody !== undefined) {
      collectUnsupportedToolTypes(link.responseBody, found);
    }
  }
  return [...found];
}

function hasTransientGatewayFallbackRejection(body: unknown): boolean {
  let sawTransientAttempt = false;
  let sawProviderSpecificRejection = false;
  for (const modelAttempt of readGatewayModelAttempts(body)) {
    for (const attempt of readProviderAttempts(modelAttempt)) {
      if (!isObject(attempt)) continue;
      const status = attempt.statusCode;
      if (typeof status === "number" && isRetryableHttpStatus(status)) sawTransientAttempt = true;
      const message =
        readStringField(attempt, "error") ?? readStringField(attempt.error, "message");
      if (
        message !== undefined &&
        (/Invalid encrypted_content in \w+ block/i.test(message) ||
          UNSUPPORTED_PROVIDER_TOOL_MATCHERS.some((match) => match(message) !== undefined))
      ) {
        sawProviderSpecificRejection = true;
      }
      if (sawTransientAttempt && sawProviderSpecificRejection) return true;
    }
  }
  return false;
}

function collectUnsupportedToolTypes(text: string, out: Set<string>): void {
  for (const match of UNSUPPORTED_PROVIDER_TOOL_MATCHERS) {
    const type = match(text);
    if (type !== undefined) out.add(type);
  }
}

function collectUnsupportedToolTypesFromValue(value: unknown, out: Set<string>): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    collectUnsupportedToolTypes(value, out);
  } else if (Array.isArray(value)) {
    for (const entry of value) collectUnsupportedToolTypesFromValue(entry, out);
  } else if (isObject(value)) {
    for (const entry of Object.values(value)) collectUnsupportedToolTypesFromValue(entry, out);
  }
}

export function extractModelCallErrorDetails(error: unknown): JsonObject {
  const modelSignals = readModelCallSignals(extractErrorSignals(error));
  const details: Record<string, JsonValue> = {};
  for (const current of walkCauseChain(error)) {
    if (current instanceof ContentFilteredModelResponseError) {
      details.finishReason = "content-filter";
      if (current.generationId) details.generationId = current.generationId;
      break;
    }
  }
  for (const key of DETAIL_KEYS) {
    const value = modelSignals[key];
    if (
      (typeof value === "string" && value.length > 0) ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      details[key] = value;
    }
  }
  return details;
}

export function extractMaxOutputTokensRejection(
  error: unknown,
): { readonly rejected: true; readonly maxAllowed?: number } | undefined {
  const modelSignals = readModelCallSignals(extractErrorSignals(error));
  const status = modelSignals.statusCode ?? modelSignals.upstreamStatusCode;
  if (status !== 400 && status !== 422) return undefined;
  const text = [
    error instanceof Error ? error.message : undefined,
    modelSignals.apiErrorMessage,
    modelSignals.upstreamMessage,
    modelSignals.responseBodySnippet,
  ]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join(" ");
  if (
    !/\b(?:max_tokens|max_completion_tokens|max_output_tokens|maxOutputTokens)\b/i.test(text) &&
    !/\boutput tokens?\b/i.test(text)
  ) {
    return undefined;
  }
  const match =
    /(?:<=|maximum(?:\s+of)?|at most|limit(?:\s+of)?|cannot exceed|must be less than or equal to|max(?:imum)?\s+value\s+is|up to)\s*([0-9,]+)/i.exec(
      text,
    );
  const parsed = match?.[1] !== undefined ? Number(match[1].replaceAll(",", "")) : Number.NaN;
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
  if (error === raw) return error;
  Object.defineProperty(error, "cause", { configurable: true, value: raw });
  return error;
}

export function isNoOutputGeneratedError(error: unknown): boolean {
  return extractErrorSignals(error).chain.some((link) => link.name === "AI_NoOutputGeneratedError");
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
  for (const current of walkCauseChain(error)) {
    if (current instanceof ModelCredentialFailure) return current;
    if (isScopedAuthorizationRequiredError(current)) return current;
  }
  return undefined;
}

export function rejectsCredential(error: unknown): boolean {
  return readModelCallSignals(extractErrorSignals(error)).statusCode === 401;
}

export function refusesOnlyTheCaller(error: unknown, perUserModel: boolean): boolean {
  const status = readModelCallSignals(extractErrorSignals(error)).statusCode;
  return perUserModel && status !== undefined && status >= 400 && status < 500;
}

export function classifyModelCallError(error: unknown): "retry" | "recoverable" | "terminal" {
  if (isTurnCancellation(error) || credentialErrorIn(error) !== undefined) return "terminal";
  if (isModelCallError(error)) {
    if (error.cause !== undefined) return classifyModelCallError(error.cause);
    if (error.reason.kind === "rate_limit" || error.reason.kind === "transient") return "retry";
    if (
      error.reason.kind === "empty_response" ||
      error.reason.kind === "context_overflow" ||
      error.reason.kind === "content_filtered"
    ) {
      return "recoverable";
    }
    if (error.reason.kind === "auth" || error.reason.kind === "request_rejected") {
      return "terminal";
    }
    return "recoverable";
  }
  if (error instanceof EmptyModelResponseError) return "recoverable";

  const signals = extractErrorSignals(error);
  if (readMaskedByokFailure(signals)?.transient === true) return "retry";

  const summary = summarizeKnownErrorSignals(signals);
  if (summary?.tags.includes("recoverable") === true) return "recoverable";
  if (summary?.tags.includes("config") === true) return "terminal";
  if (summary?.tags.includes("transient") === true) return "retry";

  if (signals.chain.some((link) => link.isRetryable === true)) return "retry";
  if (signals.chain[0]?.name === "AI_TypeValidationError") return "retry";

  const modelSignals = readModelCallSignals(signals);
  if (modelSignals.statusCode === 402) return "recoverable";
  if (
    modelSignals.upstreamType !== undefined &&
    RETRYABLE_GATEWAY_TYPES.has(modelSignals.upstreamType)
  ) {
    return "retry";
  }
  if (
    modelSignals.statusCode === 400 &&
    signals.chain.some((link) => link.bodies?.some(hasTransientGatewayFallbackRejection))
  ) {
    return "retry";
  }
  if (
    (modelSignals.upstreamType !== undefined &&
      TERMINAL_GATEWAY_TYPES.has(modelSignals.upstreamType)) ||
    modelSignals.gatewayType === "invalid_request_error" ||
    modelSignals.gatewayName === "GatewayInvalidRequestError"
  ) {
    return "terminal";
  }

  const status = modelSignals.statusCode;
  if (status !== undefined) {
    if (isRetryableHttpStatus(status)) return "retry";
    if (isAmbiguousGatewayInternalBadRequest(modelSignals)) return "recoverable";
    if (status >= 400 && status < 500) return "terminal";
  }
  return "recoverable";
}

function readModelCallSignals(signals: ErrorSignals): ModelCallErrorSignals {
  const gatewayLink = signals.chain.find(
    (link) =>
      link.name?.startsWith("Gateway") ||
      link.ownType?.endsWith("_error") ||
      link.ownType === "rate_limit_exceeded",
  );
  const upstreamLink = signals.chain.find(
    (link) =>
      link.name === "AI_APICallError" ||
      link.responseBody !== undefined ||
      (link.bodies !== undefined && link.bodies.length > 0) ||
      link.hasRequestBody === true,
  );
  const upstreamBody = readUpstreamBody(upstreamLink);
  const anyStatus = signals.chain.find((link) => link.statusCode !== undefined)?.statusCode;

  return {
    apiCallError: upstreamLink !== undefined,
    apiErrorMessage:
      upstreamBody?.apiErrorMessage ?? firstInformativeApiMessage([upstreamLink?.message]),
    gatewayName: gatewayLink?.name,
    gatewayType: gatewayLink?.ownType,
    generationId: gatewayLink?.generationId ?? upstreamBody?.generationId,
    responseBodySnippet:
      upstreamLink?.responseBody === undefined
        ? undefined
        : truncateSnippet(upstreamLink.responseBody, RESPONSE_BODY_SNIPPET_LIMIT),
    statusCode: gatewayLink?.statusCode ?? upstreamLink?.statusCode ?? anyStatus,
    upstreamMessage: upstreamBody?.message,
    upstreamStatusCode: upstreamLink?.statusCode,
    upstreamType: upstreamBody?.type,
  };
}

function readUpstreamBody(link: ErrorLink | undefined) {
  for (const body of link?.bodies ?? []) {
    if (!isObject(body)) continue;
    const error = readObjectField(body, "error");
    const generationId = readStringField(body, "generationId");
    const message = readStringField(error, "message") ?? readStringField(body, "message");
    const type = readStringField(error, "type") ?? readStringField(body, "type");
    const apiErrorMessage = firstInformativeApiMessage([
      message,
      ...readNestedApiErrorMessages(error),
      ...readNestedApiErrorMessages(body),
    ]);
    if (
      message !== undefined ||
      type !== undefined ||
      generationId !== undefined ||
      apiErrorMessage !== undefined
    ) {
      return { apiErrorMessage, generationId, message, type };
    }
  }
  return undefined;
}

function readStringField(value: unknown, key: string): string | undefined {
  if (!isObject(value)) return undefined;
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function readObjectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  const field = value[key];
  return isObject(field) ? field : undefined;
}

function readNestedApiErrorMessages(value: unknown): readonly string[] {
  if (!isObject(value)) return [];
  const out: string[] = [];
  for (const key of ["message", "error_description"] as const) {
    const field = readStringField(value, key);
    if (field !== undefined) out.push(field);
  }
  appendNestedApiFieldMessages(out, value.error);
  appendNestedApiFieldMessages(out, value.code);
  return out;
}

function appendNestedApiFieldMessages(out: string[], value: unknown): void {
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return;
  }
  if (!isObject(value)) return;
  for (const key of ["message", "error", "description", "error_description"] as const) {
    const field = readStringField(value, key);
    if (field !== undefined) out.push(field);
  }
  appendNestedApiFieldMessages(out, value.error);
}

function firstInformativeApiMessage(messages: readonly (string | undefined)[]): string | undefined {
  for (const message of messages) {
    if (message !== undefined && isInformativeApiMessage(message)) {
      return truncateSnippet(message, API_ERROR_SUMMARY_LIMIT);
    }
  }
  return undefined;
}

function isInformativeApiMessage(message: string): boolean {
  const normalized = message.trim();
  return normalized.length > 0 && !UNINFORMATIVE_MESSAGES.has(normalized);
}

function formatApiCallErrorFallback(signals: ModelCallErrorSignals): string | undefined {
  if (!signals.apiCallError) return undefined;
  const status = signals.statusCode ?? signals.upstreamStatusCode;
  const body = signals.responseBodySnippet;
  const type =
    signals.upstreamType !== undefined && isInformativeApiMessage(signals.upstreamType)
      ? signals.upstreamType
      : undefined;
  if (status === undefined && body === undefined && type === undefined) return undefined;
  const qualifiers = [status === undefined ? undefined : `HTTP ${status}`, type]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  const prefix =
    qualifiers.length === 0
      ? "Model provider API request failed"
      : `Model provider API request failed (${qualifiers})`;
  return body === undefined ? `${prefix}.` : `${prefix}: ${body}`;
}

function isGatewayErrorSignal(signals: ModelCallErrorSignals): boolean {
  return signals.gatewayName !== undefined || signals.gatewayType !== undefined;
}

function isAmbiguousGatewayInternalBadRequest(signals: ModelCallErrorSignals): boolean {
  return (
    signals.statusCode === 400 &&
    (signals.gatewayName === "GatewayInternalServerError" ||
      signals.gatewayType === "internal_server_error") &&
    (signals.upstreamType === undefined || signals.upstreamType === "internal_server_error")
  );
}

function truncateSnippet(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...<truncated>`;
}

export function extractRetryAfterMs(error: unknown): number | undefined {
  if (isModelCallError(error) && error.reason.kind === "rate_limit") {
    return error.reason.retryAfterMs;
  }
  for (const candidate of walkCauseChain(error)) {
    if (!isObject(candidate)) continue;
    const headers = candidate.responseHeaders;
    if (!isObject(headers)) continue;
    const msHeader = readHeader(headers, "retry-after-ms");
    if (msHeader !== undefined) {
      const parsed = Number(msHeader);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const secHeader = readHeader(headers, "retry-after");
    if (secHeader !== undefined) {
      const seconds = Number(secHeader);
      if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1_000);
      const timestamp = Date.parse(secHeader);
      if (Number.isFinite(timestamp)) {
        const delta = timestamp - Date.now();
        if (delta > 0) return delta;
      }
    }
  }
  return undefined;
}

function readHeader(headers: Record<string, unknown>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function isContextOverflowError(error: unknown): boolean {
  if (isModelCallError(error)) return error.reason.kind === "context_overflow";
  return summarizeKnownError(error)?.id === "model-context-overflow";
}

export function isImageRejectionError(error: unknown): boolean {
  return summarizeKnownError(error)?.id === "model-image-rejected";
}

export function toModelCallError(error: unknown): ModelCallError {
  if (isModelCallError(error)) return error;
  const missingRef = findMissingProviderReferenceError(error);
  if (missingRef !== undefined) {
    const available =
      missingRef.reference !== undefined
        ? Object.entries(missingRef.reference)
            .filter(([, value]) => typeof value === "string" && value.length > 0)
            .map(([key]) => key)
            .sort()
        : [];
    return createModelCallError({
      message: `Missing provider file reference for provider "${missingRef.provider ?? "unknown"}" (available providers: ${available.length > 0 ? available.join(", ") : "none"}).`,
      reason: { kind: "request_rejected" },
      retryable: false,
    });
  }
  const cause = toError(error);
  const { reason, retryable } = classifyModelErrorReason(error);
  return createModelCallError({
    cause,
    message: cause.message,
    reason,
    retryable,
  });
}

function findMissingProviderReferenceError(
  error: unknown,
): { readonly provider?: string; readonly reference?: Record<string, unknown> } | undefined {
  for (const link of walkCauseChain(error)) {
    if (isObject(link) && link.name === "AI_NoSuchProviderReferenceError") {
      return {
        ...(typeof link.provider === "string" && { provider: link.provider }),
        ...(isObject(link.reference) && { reference: link.reference }),
      };
    }
  }
  return undefined;
}

function classifyModelErrorReason(error: unknown): {
  readonly reason: ModelErrorReason;
  readonly retryable: boolean;
} {
  if (error instanceof EmptyModelResponseError) {
    return {
      reason: {
        ...(error.finishReason !== undefined && { finishReason: error.finishReason }),
        kind: "empty_response",
      },
      retryable: true,
    };
  }
  if (isNoOutputGeneratedError(error)) {
    return { reason: { kind: "empty_response" }, retryable: true };
  }
  if (error instanceof ContentFilteredModelResponseError) {
    return { reason: { kind: "content_filtered" }, retryable: false };
  }

  const signals = extractErrorSignals(error);
  const summary = summarizeKnownErrorSignals(signals);
  const modelSignals = readModelCallSignals(signals);
  const status = modelSignals.statusCode ?? modelSignals.upstreamStatusCode;

  if (summary?.id === "model-context-overflow") {
    return { reason: { kind: "context_overflow" }, retryable: false };
  }
  if (summary?.tags.includes("refused") === true) {
    return { reason: { kind: "content_filtered" }, retryable: false };
  }
  if (
    status === 401 ||
    status === 403 ||
    summary?.id === "model-provider-api-key-missing" ||
    modelSignals.upstreamType === "authentication_error" ||
    modelSignals.gatewayType === "authentication_error"
  ) {
    return {
      reason: { kind: "auth", ...(status !== undefined && { status }) },
      retryable: false,
    };
  }
  if (
    status === 429 ||
    modelSignals.upstreamType === "rate_limit_exceeded" ||
    modelSignals.gatewayType === "rate_limit_exceeded"
  ) {
    const retryAfterMs = extractRetryAfterMs(error);
    return {
      reason: {
        kind: "rate_limit",
        ...(retryAfterMs !== undefined && { retryAfterMs }),
        ...(status !== undefined && { status }),
      },
      retryable: true,
    };
  }
  if (classifyModelCallError(error) === "retry") {
    return {
      reason: { kind: "transient", ...(status !== undefined && { status }) },
      retryable: true,
    };
  }
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    modelSignals.gatewayType === "invalid_request_error" ||
    modelSignals.upstreamType === "invalid_request_error" ||
    modelSignals.upstreamType === "model_not_found" ||
    modelSignals.gatewayName === "GatewayInvalidRequestError" ||
    summary?.id === "model-capability-unsupported"
  ) {
    return {
      reason: { kind: "request_rejected", ...(status !== undefined && { status }) },
      retryable: false,
    };
  }
  return {
    reason: { kind: "unknown", ...(status !== undefined && { status }) },
    retryable: false,
  };
}
