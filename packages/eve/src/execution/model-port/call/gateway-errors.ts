import type { ModelErrorsPort } from "#context/core-host.js";
import { hasUnsupportedProviderToolMessage } from "#execution/model-port/call/errors.js";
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

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function isTransientHttpStatus(status: number | undefined): boolean {
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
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

function truncateSnippet(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...<truncated>`;
}

function isInformativeApiMessage(message: string): boolean {
  const normalized = message.trim();
  return normalized.length > 0 && !UNINFORMATIVE_MESSAGES.has(normalized);
}

function firstInformativeApiMessage(messages: readonly (string | undefined)[]): string | undefined {
  for (const message of messages) {
    if (message !== undefined && isInformativeApiMessage(message)) {
      return truncateSnippet(message, API_ERROR_SUMMARY_LIMIT);
    }
  }
  return undefined;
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
          hasUnsupportedProviderToolMessage(message))
      ) {
        sawProviderSpecificRejection = true;
      }
      if (sawTransientAttempt && sawProviderSpecificRejection) return true;
    }
  }
  return false;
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

function readMaskedByokFailure(signals: ErrorSignals) {
  for (const link of signals.chain) {
    for (const body of link.bodies ?? []) {
      const masked = readMaskedByokFailureFromBody(body);
      if (masked !== undefined) return masked;
    }
  }
  return undefined;
}

function isGatewayErrorSignal(signals: ModelCallErrorSignals): boolean {
  return signals.gatewayName !== undefined || signals.gatewayType !== undefined;
}

function upstreamRejectionName(signals: ModelCallErrorSignals): string {
  return isGatewayErrorSignal(signals)
    ? "AI Gateway model request rejected"
    : "Model provider API error";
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

function extractUpstreamRejection(
  modelSignals: ModelCallErrorSignals,
  maskedMessage?: string,
): { readonly message: string; readonly name: string } | null {
  if (maskedMessage !== undefined) {
    return {
      message: truncateSnippet(maskedMessage, API_ERROR_SUMMARY_LIMIT),
      name: upstreamRejectionName(modelSignals),
    };
  }
  if (isTransientHttpStatus(modelSignals.statusCode ?? modelSignals.upstreamStatusCode)) {
    return null;
  }
  if (modelSignals.apiErrorMessage !== undefined) {
    return { message: modelSignals.apiErrorMessage, name: upstreamRejectionName(modelSignals) };
  }
  if (modelSignals.statusCode === 400 && isGatewayErrorSignal(modelSignals)) {
    return {
      message: GATEWAY_MODEL_REQUEST_REJECTED_MESSAGE,
      name: "AI Gateway model request rejected",
    };
  }
  const fallback = formatApiCallErrorFallback(modelSignals);
  return fallback === undefined
    ? null
    : { message: fallback, name: upstreamRejectionName(modelSignals) };
}

function isAmbiguousGatewayInternalBadRequest(signals: ModelCallErrorSignals): boolean {
  return (
    signals.statusCode === 400 &&
    (signals.gatewayName === "GatewayInternalServerError" ||
      signals.gatewayType === "internal_server_error") &&
    (signals.upstreamType === undefined || signals.upstreamType === "internal_server_error")
  );
}

function describeGatewayFailure(signals: ErrorSignals, _known: SemanticErrorSummary | null) {
  const modelSignals = readModelCallSignals(signals);
  const maskedByok = readMaskedByokFailure(signals);
  const details: Record<string, JsonValue> = {};
  for (const key of DETAIL_KEYS) {
    const value = modelSignals[key];
    if (
      (typeof value === "string" && value.length > 0) ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      details[key] = value;
    }
  }
  return {
    ambiguousGatewayBadRequest: isAmbiguousGatewayInternalBadRequest(modelSignals),
    details,
    gatewayTerminal:
      (modelSignals.upstreamType !== undefined &&
        TERMINAL_GATEWAY_TYPES.has(modelSignals.upstreamType)) ||
      modelSignals.gatewayType === "invalid_request_error" ||
      modelSignals.gatewayName === "GatewayInvalidRequestError",
    maskedByok,
    rejection: extractUpstreamRejection(modelSignals, maskedByok?.message),
    retryableGatewayType:
      (modelSignals.upstreamType !== undefined &&
        RETRYABLE_GATEWAY_TYPES.has(modelSignals.upstreamType)) ||
      (modelSignals.statusCode === 400 &&
        signals.chain.some((link) => link.bodies?.some(hasTransientGatewayFallbackRejection))),
  };
}

export const eveModelErrorsPort: ModelErrorsPort = {
  describeGatewayFailure,
  extractWorkflowStreamWriteDetails: extractWorkflowStreamWriteErrorDetails,
};
