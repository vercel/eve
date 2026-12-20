import "#runtime/register-eve-host.js";
import { NoSuchProviderReferenceError } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import {
  classifyModelCallError,
  ContentFilteredModelResponseError,
  EmptyModelResponseError,
  ModelStreamStalledError,
  toModelCallError,
} from "#execution/model-port/call/errors.js";
import { createModelCallError, isModelCallError } from "#shared/model-error.js";

function apiError(
  message: string,
  extra: {
    readonly statusCode?: number;
    readonly responseBody?: string;
    readonly responseHeaders?: Record<string, string>;
    readonly isRetryable?: boolean;
    readonly name?: string;
  } = {},
) {
  return Object.assign(new Error(message), {
    isRetryable: false,
    name: "AI_APICallError",
    ...extra,
  });
}

describe("ModelCallError classification", () => {
  it("recognizes ModelCallError structurally via isModelCallError() without requiring instanceof", () => {
    const err = createModelCallError({
      message: "Rate limited",
      reason: { kind: "rate_limit", retryAfterMs: 1_500, status: 429 },
      retryable: true,
    });
    expect(isModelCallError(err)).toBe(true);
    expect(
      isModelCallError({
        kind: "eve.model_error",
        message: "Cross-realm clone",
        name: "ModelCallError",
        reason: { kind: "transient", status: 503 },
        retryable: true,
      }),
    ).toBe(true);
    expect(isModelCallError(new Error("plain error"))).toBe(false);
    expect(isModelCallError(null)).toBe(false);
    expect(toModelCallError(err)).toBe(err);
  });

  it("classifies rate_limit with retryAfterMs from response headers", () => {
    const raw = apiError("Too many requests", {
      isRetryable: true,
      responseHeaders: { "retry-after": "2" },
      statusCode: 429,
    });
    const classified = toModelCallError(raw);
    expect(isModelCallError(classified)).toBe(true);
    expect(classified.retryable).toBe(true);
    expect(classified.reason).toEqual({ kind: "rate_limit", retryAfterMs: 2_000, status: 429 });
    expect(classified.cause).toBe(raw);
  });

  it("classifies transient provider and stream errors", () => {
    const serverErr = toModelCallError(
      apiError("Service Unavailable", { isRetryable: true, statusCode: 503 }),
    );
    expect(serverErr.retryable).toBe(true);
    expect(serverErr.reason).toEqual({ kind: "transient", status: 503 });

    const stalled = toModelCallError(new ModelStreamStalledError({ cause: new Error("timeout") }));
    expect(stalled.retryable).toBe(true);
    expect(stalled.reason).toEqual({ kind: "transient" });
  });

  it("classifies context_overflow", () => {
    const raw = apiError("prompt is too long: 210000 tokens > 200000 maximum", { statusCode: 400 });
    const classified = toModelCallError(raw);
    expect(classified.retryable).toBe(false);
    expect(classified.reason).toEqual({ kind: "context_overflow" });
    expect(classified.cause).toBe(raw);
  });

  it("classifies empty_response and preserves finishReason", () => {
    const raw = new EmptyModelResponseError({ finishReason: "length", reasoningTail: "thinking" });
    const classified = toModelCallError(raw);
    expect(classified.retryable).toBe(true);
    expect(classified.reason).toEqual({ finishReason: "length", kind: "empty_response" });
    expect(classified.cause).toBe(raw);
  });

  it("classifies content_filtered for response filters and provider policy refusals", () => {
    const filtered = toModelCallError(new ContentFilteredModelResponseError("gen_123"));
    expect(filtered.retryable).toBe(false);
    expect(filtered.reason).toEqual({ kind: "content_filtered" });

    const refused = toModelCallError(
      apiError("Blocked by safety filter", {
        responseBody: JSON.stringify({ error: { code: "content_filter", message: "Blocked" } }),
        statusCode: 400,
      }),
    );
    expect(refused.retryable).toBe(false);
    expect(refused.reason).toEqual({ kind: "content_filtered" });
  });

  it("classifies auth failures for 401, 403, and missing API keys", () => {
    expect(toModelCallError(apiError("Unauthorized", { statusCode: 401 }))).toMatchObject({
      reason: { kind: "auth", status: 401 },
      retryable: false,
    });
    expect(toModelCallError(apiError("Forbidden", { statusCode: 403 }))).toMatchObject({
      reason: { kind: "auth", status: 403 },
      retryable: false,
    });
    const missingKey = Object.assign(new Error("API key is missing"), {
      name: "AI_LoadAPIKeyError",
    });
    expect(toModelCallError(missingKey)).toMatchObject({
      reason: { kind: "auth" },
      retryable: false,
    });
  });

  it("classifies provider-specific 400 quirks into normalized semantic request_rejected facts", () => {
    const cases = [
      [
        apiError("Could not process image: image exceeds 5 MB maximum", { statusCode: 400 }),
        { imageRejected: true, kind: "request_rejected", status: 400 },
      ],
      [
        apiError("max_tokens: 65536 > 16384 maximum allowed", { statusCode: 400 }),
        { kind: "request_rejected", maxOutputTokensLimit: 16_384, status: 400 },
      ],
      [
        apiError("tool type 'web_search_20250305' is not supported", {
          responseBody: JSON.stringify({
            error: { message: "tool type 'web_search_20250305' is not supported" },
          }),
          statusCode: 400,
        }),
        { kind: "request_rejected", status: 400, unsupportedTools: ["web_search"] },
      ],
    ] as const;
    for (const [raw, expected] of cases) {
      const classified = toModelCallError(raw);
      expect(classified.retryable).toBe(false);
      expect(classified.reason).toEqual(expected);
      expect(classified.cause).toBe(raw);
    }
  });

  it("classifies unclassified errors as unknown", () => {
    const raw = new Error("Unexpected socket error");
    const classified = toModelCallError(raw);
    expect(classified.retryable).toBe(false);
    expect(classified.reason).toEqual({ kind: "unknown" });
    expect(classified.cause).toBe(raw);
  });

  it("preserves recoverable session-lifecycle classification for wrapped 402 and ambiguous gateway 400 failures", () => {
    const paymentRequired = toModelCallError(
      apiError("The account is out of credits.", { statusCode: 402 }),
    );
    expect(paymentRequired.reason).toEqual({ kind: "request_rejected", status: 402 });
    expect(classifyModelCallError(paymentRequired)).toBe("recoverable");

    const gatewayInternal = toModelCallError(
      Object.assign(new Error("Gateway internal bad request"), {
        name: "GatewayInternalServerError",
        statusCode: 400,
      }),
    );
    expect(gatewayInternal.reason).toEqual({ kind: "request_rejected", status: 400 });
    expect(classifyModelCallError(gatewayInternal)).toBe("recoverable");

    const gatewayInternalTyped = toModelCallError(
      Object.assign(new Error("Gateway internal bad request"), {
        statusCode: 400,
        type: "internal_server_error",
      }),
    );
    expect(classifyModelCallError(gatewayInternalTyped)).toBe("recoverable");

    const gatewayWithTerminalUpstream = toModelCallError(
      Object.assign(
        new Error("Gateway bad request", {
          cause: Object.assign(new Error("Invalid input"), {
            data: { error: { type: "invalid_request_error" } },
            name: "AI_APICallError",
            statusCode: 400,
          }),
        }),
        { name: "GatewayInternalServerError", statusCode: 400 },
      ),
    );
    expect(classifyModelCallError(gatewayWithTerminalUpstream)).toBe("terminal");
  });

  it("classifies standalone network stream disconnects as retryable transient failures", () => {
    const terminated = toModelCallError(new TypeError("terminated"));
    expect(terminated.retryable).toBe(true);
    expect(terminated.reason).toEqual({ kind: "transient" });
    expect(classifyModelCallError(terminated)).toBe("retry");

    for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"] as const) {
      const err = toModelCallError(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error(`network ${code}`), { code }),
        }),
      );
      expect(err.retryable).toBe(true);
      expect(err.reason).toEqual({ kind: "transient" });
      expect(classifyModelCallError(err)).toBe("retry");
    }
  });

  it("classifies AI_NoSuchProviderReferenceError as sanitized nonretryable request_rejected without leaking file IDs", () => {
    const secretId = "file-secret-999";
    const sdkError = new NoSuchProviderReferenceError({
      message: `No reference for anthropic; saw ${secretId}`,
      provider: "anthropic",
      reference: { openai: secretId },
    });
    const classified = toModelCallError(sdkError);
    expect(isModelCallError(classified)).toBe(true);
    expect(classified.retryable).toBe(false);
    expect(classified.reason).toEqual({ kind: "request_rejected" });
    expect(classified.message).toContain('provider "anthropic"');
    expect(classified.message).toContain("available providers: openai");
    expect(classified.message).not.toContain(secretId);
    expect(classified.cause).toBeUndefined();

    const wrapped = toModelCallError(new Error("request failed", { cause: sdkError }));
    expect(wrapped.retryable).toBe(false);
    expect(wrapped.reason).toEqual({ kind: "request_rejected" });
    expect(wrapped.message).not.toContain(secretId);
    expect(wrapped.cause).toBeUndefined();
  });
});
