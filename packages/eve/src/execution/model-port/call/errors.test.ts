import "#runtime/register-eve-host.js";
import { APICallError, StreamProviderError, TypeValidationError } from "ai";
import { describe, expect, it } from "vitest";

import {
  classifyModelCallError as rawClassifyModelCallError,
  ContentFilteredModelResponseError,
  describeModelCallError as rawDescribeModelCallError,
  EmptyModelResponseError,
  extractModelCallErrorDetails as rawExtractModelCallErrorDetails,
  extractRetryAfterMs,
  extractUnsupportedProviderToolTypes,
  isNoOutputGeneratedError,
  ModelStreamStalledError,
  normalizeModelStreamError,
  toModelCallError as rawToModelCallError,
} from "#execution/model-port/call/errors.js";
import { modelCallErrorInfo as rawModelCallErrorInfo } from "#execution/model-port/call/failure.js";
import { eveModelErrorsPort } from "#execution/model-port/call/gateway-errors.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";

const classifyModelCallError = (error: unknown) =>
  rawClassifyModelCallError(error, eveModelErrorsPort);
const describeModelCallError = (error: unknown) =>
  rawDescribeModelCallError(error, eveModelErrorsPort);
const extractModelCallErrorDetails = (error: unknown) =>
  rawExtractModelCallErrorDetails(error, eveModelErrorsPort);
const extractUpstreamRejectionMessage = (error: unknown) => describeModelCallError(error).rejection;
const isImageRejectionError = (error: unknown) => {
  const reason = toModelCallError(error).reason;
  return reason.kind === "request_rejected" && reason.imageRejected === true;
};
const toModelCallError = (error: unknown) => rawToModelCallError(error, eveModelErrorsPort);
const modelCallErrorInfo = (error: unknown) => rawModelCallErrorInfo(error, eveModelErrorsPort);

const cyberPolicyBody = {
  code: "cyber_policy",
  message: "This content was flagged for possible cybersecurity risk.",
  type: "invalid_request",
};

function noOutputGeneratedError(): Error {
  const error = new Error("No output generated. The model stream ended without a finish chunk.");
  error.name = "AI_NoOutputGeneratedError";
  return error;
}

function gatewayAuthError(message: string): Error {
  const error = new Error(message);
  error.name = "GatewayAuthenticationError";
  return error;
}

function gatewayModelCallError(input: {
  readonly gatewayName?: string;
  readonly gatewayType?: string;
  readonly statusCode?: number;
  readonly upstreamMessage?: string;
  readonly upstreamStatusCode?: number;
  readonly upstreamType?: string;
}): Error {
  const upstreamMessage = input.upstreamMessage ?? "Bad Request";
  const responseBody = JSON.stringify({
    error: {
      message: upstreamMessage,
      type: input.upstreamType,
    },
    generationId: "gen_test",
  });
  const upstream = Object.assign(new Error("[object Object]"), {
    data: {
      error: {
        message: upstreamMessage,
        type: input.upstreamType,
      },
      generationId: "gen_test",
    },
    isRetryable: false,
    name: "AI_APICallError",
    requestBodyValues: {
      tools: [{ inputSchema: { description: "large schema ".repeat(500) } }],
    },
    responseBody,
    statusCode: input.upstreamStatusCode ?? input.statusCode,
  });
  const error = Object.assign(
    new Error(`${input.gatewayName ?? "Gateway"}: ${upstreamMessage}`, { cause: upstream }),
    {
      generationId: "gen_test",
      isRetryable: false,
      name: input.gatewayName ?? "GatewayInternalServerError",
      statusCode: input.statusCode,
      type: input.gatewayType,
    },
  );
  return error;
}

function directApiCallError(input: {
  readonly data?: Record<string, unknown>;
  readonly message?: string;
  readonly responseBody?: string;
  readonly statusCode?: number;
}): Error {
  return Object.assign(new Error(input.message ?? "AI_APICallError"), {
    data: input.data,
    isRetryable: false,
    name: "AI_APICallError",
    responseBody: input.responseBody,
    statusCode: input.statusCode,
  });
}

describe("isNoOutputGeneratedError", () => {
  it("matches the AI SDK error by name", () => {
    expect(isNoOutputGeneratedError(noOutputGeneratedError())).toBe(true);
  });

  it("matches when nested in a cause chain", () => {
    const wrapped = new Error("stream failed", { cause: noOutputGeneratedError() });
    expect(isNoOutputGeneratedError(wrapped)).toBe(true);
  });

  it("matches a prototype-stripped plain-object shape", () => {
    expect(
      isNoOutputGeneratedError({
        message: "No output generated.",
        name: "AI_NoOutputGeneratedError",
      }),
    ).toBe(true);
  });

  it("rejects other errors and non-objects", () => {
    expect(isNoOutputGeneratedError(new Error("No output generated."))).toBe(false);
    expect(isNoOutputGeneratedError(gatewayAuthError("denied"))).toBe(false);
    expect(isNoOutputGeneratedError("AI_NoOutputGeneratedError")).toBe(false);
    expect(isNoOutputGeneratedError(undefined)).toBe(false);
  });
});

describe("EmptyModelResponseError", () => {
  it("preserves the normalized SDK rejection as cause", () => {
    const sdkError = noOutputGeneratedError();
    const error = new EmptyModelResponseError({ cause: sdkError });
    expect(error.cause).toBe(sdkError);
    expect(error.message).toContain("did not return a response");
  });
});

describe("ContentFilteredModelResponseError", () => {
  it("reports safe filtering diagnostics without classifying the response as retryable", () => {
    const error = new ContentFilteredModelResponseError("gen_filtered");
    expect(classifyModelCallError(error)).toBe("recoverable");
    expect(extractModelCallErrorDetails(error)).toEqual({
      finishReason: "content-filter",
      generationId: "gen_filtered",
    });
    expect(extractModelCallErrorDetails(new ContentFilteredModelResponseError())).toEqual({
      finishReason: "content-filter",
    });
  });
});

describe("normalizeModelStreamError", () => {
  it("retains a plain provider payload for classification", () => {
    const raw = { message: "Overloaded", type: "overloaded_error" };
    const error = normalizeModelStreamError(raw);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Overloaded");
    expect(error.cause).toBe(raw);
    expect(classifyModelCallError(error)).toBe("retry");
  });

  it("returns Error instances unchanged", () => {
    const raw = new Error("stream failed");

    expect(normalizeModelStreamError(raw)).toBe(raw);
  });
});

describe("classifyModelCallError", () => {
  it("returns recoverable for an empty model response, never retry", () => {
    expect(classifyModelCallError(new EmptyModelResponseError())).toBe("recoverable");
  });

  it("retries a stalled model stream", () => {
    const timeout = new DOMException("Chunk timeout of 600000ms exceeded", "TimeoutError");
    expect(classifyModelCallError(new ModelStreamStalledError({ cause: timeout }))).toBe("retry");
  });

  it("returns terminal for a turn cancellation, even when marked retryable", () => {
    expect(classifyModelCallError(new TurnCancelledError())).toBe("terminal");

    const wrapped = Object.assign(new Error("socket hang up"), {
      cause: new TurnCancelledError(),
      isRetryable: true,
    });
    expect(classifyModelCallError(wrapped)).toBe("terminal");
  });

  it("returns retry when the AI SDK marks the error as retryable", () => {
    const err = Object.assign(new Error("upstream flaky"), { isRetryable: true });
    expect(classifyModelCallError(err)).toBe("retry");
  });

  it("returns retry for Anthropic overloaded stream payloads", () => {
    const overloaded = {
      message: "Overloaded",
      type: "overloaded_error",
    };

    expect(classifyModelCallError(overloaded)).toBe("retry");
    expect(classifyModelCallError(new Error("stream failed", { cause: overloaded }))).toBe("retry");
  });

  it("returns retry for an AI Gateway stream timeout payload", () => {
    const payload = {
      code: "gateway_stream_timeout",
      message: "Stream exceeded maximum duration before function timeout",
      origin: "gateway",
    };

    expect(classifyModelCallError(normalizeModelStreamError(payload))).toBe("retry");
    expect(classifyModelCallError(payload)).toBe("retry");
  });

  it("returns retry for a stream chunk that failed the provider schema", () => {
    const error = new TypeValidationError({
      cause: new Error("Invalid input: expected string, received undefined"),
      value: { type: "response.output_text.delta" },
    });

    expect(classifyModelCallError(normalizeModelStreamError(error))).toBe("retry");
  });

  it("does not retry invalid provider options that wrap a validation error", () => {
    const error = Object.assign(
      new Error("invalid openai provider options", {
        cause: new TypeValidationError({ cause: new Error("Invalid input"), value: {} }),
      }),
      { name: "AI_InvalidArgumentError" },
    );

    expect(classifyModelCallError(error)).toBe("recoverable");
    expect(modelCallErrorInfo(error).message).toBe("invalid openai provider options");
  });

  it("returns retry for an AI Gateway stream the provider ended before its finish", () => {
    const message = "Upstream stream ended before terminal chunk";

    expect(
      classifyModelCallError(
        normalizeModelStreamError(
          new StreamProviderError({ code: "gateway_stream_terminated", message }),
        ),
      ),
    ).toBe("retry");
    expect(
      classifyModelCallError(normalizeModelStreamError(new StreamProviderError({ message }))),
    ).toBe("retry");
  });

  it("returns retry for HTTP statuses the AI SDK treats as retryable", () => {
    for (const statusCode of [408, 409, 429]) {
      const err = Object.assign(new Error("retryable"), { statusCode });
      expect(classifyModelCallError(err)).toBe("retry");
    }
  });

  it("returns retry for 5xx server errors", () => {
    for (const statusCode of [500, 502, 503, 504]) {
      const err = Object.assign(new Error("server down"), { statusCode });
      expect(classifyModelCallError(err)).toBe("retry");
    }
  });

  it.each([
    {
      title: "a provider tool",
      error:
        "tools.0: Input tag 'web_search_20250305' found using 'type' does not match any of the expected tags",
      omitData: true,
    },
    {
      title: "a history block",
      error: "messages.5.content.0: Invalid encrypted_content in search_result block",
    },
  ])(
    "retries an AI Gateway 400 when a fallback rejects $title during an outage",
    ({ error, omitData }) => {
      expect(
        classifyModelCallError(
          gatewayRoutedError({
            gatewayName: "GatewayInternalServerError",
            gatewayType: "internal_server_error",
            omitData,
            providerAttempts: [
              { credentialType: "system", provider: "anthropic", statusCode: 503 },
              { credentialType: "system", error, provider: "bedrock", statusCode: 400 },
            ],
            upstreamMessage: "Bad Request",
            upstreamType: "AI_APICallError",
          }),
        ),
      ).toBe("retry");
    },
  );

  it.each([
    {
      title: "all providers reject the request",
      primaryStatus: 400,
      fallbackError: "tool type 'web_search_20250305' is not supported",
    },
    {
      title: "the fallback only gives a generic rejection",
      primaryStatus: 503,
      fallbackError: "Bad Request",
    },
  ])("keeps an AI Gateway 400 terminal when $title", ({ primaryStatus, fallbackError }) => {
    expect(
      classifyModelCallError(
        gatewayRoutedError({
          gatewayName: "GatewayInternalServerError",
          gatewayType: "internal_server_error",
          providerAttempts: [
            { credentialType: "system", provider: "anthropic", statusCode: primaryStatus },
            {
              credentialType: "system",
              error: fallbackError,
              provider: "bedrock",
              statusCode: 400,
            },
          ],
          upstreamMessage: "Bad Request",
          upstreamType: "AI_APICallError",
        }),
      ),
    ).toBe("terminal");
  });

  it("returns recoverable for ambiguous GatewayInternalServerError 400 responses", () => {
    const err = gatewayModelCallError({
      gatewayName: "GatewayInternalServerError",
      gatewayType: "internal_server_error",
      statusCode: 400,
      upstreamStatusCode: 400,
      upstreamType: "internal_server_error",
    });

    expect(classifyModelCallError(err)).toBe("recoverable");
  });

  it("returns recoverable when AI Gateway billing can be fixed outside the session", () => {
    expect(
      classifyModelCallError(Object.assign(new Error("payment required"), { statusCode: 402 })),
    ).toBe("recoverable");
  });

  it("retries an AI Gateway 402 that asks to retry shortly instead of reporting exhausted credits", () => {
    const err = gatewayModelCallError({
      gatewayName: "GatewayInternalServerError",
      gatewayType: "internal_server_error",
      statusCode: 402,
      upstreamMessage:
        "AI Gateway credit balance verification is temporarily throttled. Please retry shortly.",
      upstreamType: "insufficient_funds",
    });

    expect(summarizeKnownError(err)?.id).toBe("gateway-credit-check-throttled");
    expect(classifyModelCallError(err)).toBe("retry");
  });

  it.each([
    "AI Gateway requires a valid credit card on file to service requests.",
    "Model call failed: Free tier users do not have access to this model.",
    "Model call failed: Free tier requests on this model are rate-limited.",
  ])("returns recoverable for the AI Gateway plan error: %s", (message) => {
    const err = Object.assign(new Error(message), {
      name: "GatewayInvalidRequestError",
      statusCode: 403,
      type: "invalid_request_error",
    });

    expect(classifyModelCallError(err)).toBe("recoverable");
  });

  it("keeps a policy refusal terminal and reports AI Gateway's message", () => {
    const upstreamMessage =
      "Your team (acme-test) has restricted access to this provider. Providers considered: mistral";
    const err = gatewayModelCallError({
      gatewayType: "internal_server_error",
      statusCode: 403,
      upstreamMessage,
      upstreamType: "no_providers_available",
    });

    expect(summarizeKnownError(err)?.id).toBe("gateway-policy-refused");
    expect(classifyModelCallError(err)).toBe("terminal");
    expect(modelCallErrorInfo(err)).toEqual({
      code: "MODEL_CALL_FAILED",
      message: upstreamMessage,
    });
  });

  it("returns terminal for explicit Gateway invalid-request errors", () => {
    const err = gatewayModelCallError({
      gatewayName: "GatewayInvalidRequestError",
      gatewayType: "invalid_request_error",
      statusCode: 400,
      upstreamStatusCode: 400,
      upstreamType: "invalid_request_error",
    });

    expect(classifyModelCallError(err)).toBe("terminal");
  });

  const invalidPromptMessage =
    "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";
  const azureUrl = "https://example.openai.azure.com/openai/deployments/gpt/chat/completions";
  const azureContentFilterBody = {
    error: {
      code: "content_filter",
      innererror: { code: "ResponsibleAIPolicyViolation" },
      message: "The response was filtered",
      param: "prompt",
      status: 400,
      type: null,
    },
  };

  it.each([
    {
      title: "OpenAI cyber_policy error frame before any output",
      message: cyberPolicyBody.message,
      body: { type: "error", error: cyberPolicyBody },
    },
    {
      title: "OpenAI cyber_policy HTTP 400",
      message: cyberPolicyBody.message,
      body: { error: cyberPolicyBody },
    },
    {
      title: "OpenAI invalid_prompt HTTP 400",
      message: invalidPromptMessage,
      body: {
        error: {
          code: "invalid_prompt",
          message: invalidPromptMessage,
          type: "invalid_request_error",
        },
      },
    },
    {
      title: "OpenAI invalid_prompt response.failed frame before any output",
      message: invalidPromptMessage,
      body: {
        type: "response.failed",
        response: {
          error: {
            code: "invalid_prompt",
            message: invalidPromptMessage,
          },
        },
      },
    },
    {
      title: "OpenAI bio_policy response.failed frame marked retryable by @ai-sdk/openai",
      message: "This content was flagged for possible biological risk.",
      statusCode: 500,
      isRetryable: true,
      body: {
        type: "response.failed",
        response: {
          error: {
            code: "bio_policy",
            message: "This content was flagged for possible biological risk.",
          },
        },
      },
    },
    {
      title: "Azure OpenAI content_filter HTTP 400",
      url: azureUrl,
      message: azureContentFilterBody.error.message,
      body: azureContentFilterBody,
    },
    {
      title: "Azure OpenAI content_filter stream frame marked retryable by @ai-sdk/openai",
      url: azureUrl,
      message: azureContentFilterBody.error.message,
      statusCode: 500,
      isRetryable: true,
      body: azureContentFilterBody,
    },
  ])(
    "returns recoverable without retrying when the provider refuses a prompt with $title",
    ({
      url = "https://api.openai.com/v1/responses",
      message,
      body,
      statusCode = 400,
      isRetryable = false,
    }) => {
      const err = new APICallError({
        message,
        url,
        requestBodyValues: {},
        statusCode,
        responseBody: JSON.stringify(body),
        data: body,
        isRetryable,
      });

      expect(classifyModelCallError(err)).toBe("recoverable");
      expect(summarizeKnownError(err)?.tags).toContain("refused");
    },
  );

  it.each([
    {
      title: "Anthropic's 400",
      error: directApiCallError({
        message: "prompt is too long: 215000 tokens > 200000 maximum",
        statusCode: 400,
      }),
    },
    {
      title: "Bedrock's 400 relayed by AI Gateway",
      error: gatewayModelCallError({
        gatewayName: "GatewayInvalidRequestError",
        gatewayType: "invalid_request_error",
        statusCode: 400,
        upstreamMessage: "Input is too long for requested model.",
        upstreamType: "invalid_request_error",
      }),
    },
    {
      title: "OpenAI's stream error",
      error: normalizeModelStreamError({
        code: "context_length_exceeded",
        message: "Your input exceeds the context window of this model.",
        sequence_number: 1,
        type: "error",
      }),
    },
  ])("returns recoverable when the provider rejects a request as too long: $title", ({ error }) => {
    expect(classifyModelCallError(error)).toBe("recoverable");
    expect(summarizeKnownError(error)?.id).toBe("model-context-overflow");
  });

  it("returns terminal for structural 4xx errors", () => {
    for (const statusCode of [400, 401, 403, 404, 413]) {
      const err = Object.assign(new Error("bad req"), { statusCode });
      expect(classifyModelCallError(err)).toBe("terminal");
    }
  });

  it("reads statusCode off the cause chain", () => {
    const inner = Object.assign(new Error("upstream"), { statusCode: 503 });
    const outer = new Error("gateway", { cause: inner });
    expect(classifyModelCallError(outer)).toBe("retry");
  });

  it("treats known network failures as retry-worthy, by structural signals only", () => {
    const econnreset = Object.assign(new Error("socket error"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(classifyModelCallError(econnreset)).toBe("retry");

    const fetchFailed = new Error("fetch failed");
    expect(classifyModelCallError(fetchFailed)).toBe("retry");

    for (const code of ["UND_ERR_BODY_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]) {
      const timeout = new TypeError("request aborted", {
        cause: Object.assign(new Error("undici timeout"), { code }),
      });
      expect(classifyModelCallError(timeout)).toBe("retry");
    }

    expect(classifyModelCallError(new TypeError("terminated"))).toBe("retry");

    expect(classifyModelCallError(new Error("network configuration invalid"))).toBe("recoverable");
    expect(classifyModelCallError(new Error("provider terminated the request"))).toBe(
      "recoverable",
    );
  });

  it("falls back to recoverable for unknown errors so the session parks instead of dying", () => {
    expect(classifyModelCallError(new Error("mystery"))).toBe("recoverable");
    expect(classifyModelCallError("weird string throw")).toBe("recoverable");
    expect(classifyModelCallError(null)).toBe("recoverable");
  });

  it("retries a transient BYOK failure masked by AI Gateway's system-credential 400 retry", () => {
    for (const statusCode of [408, 409, 429, 503]) {
      const err = gatewayRoutedError({
        providerAttempts: [
          {
            credentialType: "byok",
            error: `Provider returned ${statusCode}`,
            provider: "azure",
            statusCode,
          },
          {
            credentialType: "system",
            error: "invalid_encrypted_content",
            provider: "azure",
            statusCode: 400,
          },
        ],
      });

      expect(classifyModelCallError(err)).toBe("retry");
    }
  });

  it("retries a masked BYOK attempt with no HTTP status, including when routing is only in responseBody", () => {
    const err = gatewayRoutedError({
      omitData: true,
      providerAttempts: [
        {
          credentialType: "byok",
          error: "getaddrinfo ENOTFOUND my-azure.openai.azure.com",
          provider: "azure",
        },
        {
          credentialType: "system",
          error: "invalid_encrypted_content",
          provider: "azure",
          statusCode: 400,
        },
      ],
    });

    expect(classifyModelCallError(err)).toBe("retry");
    expect(modelCallErrorInfo(err)).toEqual({
      code: "MODEL_CALL_FAILED",
      message: "getaddrinfo ENOTFOUND my-azure.openai.azure.com",
    });
  });

  it("keeps a masked non-transient BYOK 4xx terminal and names it by the BYOK error", () => {
    const err = gatewayRoutedError({
      providerAttempts: [
        {
          credentialType: "byok",
          error: "Unsupported image media type",
          provider: "azure",
          statusCode: 400,
        },
        {
          credentialType: "system",
          error: "invalid_encrypted_content",
          provider: "azure",
          statusCode: 400,
        },
      ],
    });

    expect(classifyModelCallError(err)).toBe("terminal");
    expect(modelCallErrorInfo(err)).toEqual({
      code: "MODEL_CALL_FAILED",
      message: "Unsupported image media type",
    });
  });

  it("does not treat a fallback to another provider or model as a masked BYOK failure", () => {
    const otherProvider = gatewayRoutedError({
      providerAttempts: [
        {
          credentialType: "byok",
          error: "Azure upstream unavailable",
          provider: "azure",
          statusCode: 503,
        },
        {
          credentialType: "system",
          error: "invalid_encrypted_content",
          provider: "openai",
          statusCode: 400,
        },
      ],
    });
    const otherModel = gatewayRoutedError({
      modelAttempts: [
        {
          canonicalSlug: "openai/gpt-5",
          providerAttempts: [
            {
              credentialType: "byok",
              error: "Azure upstream unavailable",
              provider: "azure",
              statusCode: 503,
            },
            {
              credentialType: "system",
              error: "invalid_encrypted_content",
              provider: "azure",
              statusCode: 400,
            },
          ],
        },
        {
          canonicalSlug: "anthropic/claude-opus-4.7",
          providerAttempts: [
            {
              credentialType: "system",
              error: "Bad Request",
              provider: "anthropic",
              statusCode: 400,
            },
          ],
        },
      ],
    });

    expect(classifyModelCallError(otherProvider)).toBe("terminal");
    expect(classifyModelCallError(otherModel)).toBe("terminal");
  });
});

describe("extractUpstreamRejectionMessage", () => {
  it("summarizes Gateway 400 model request failures without blaming tool input", () => {
    const summary = extractUpstreamRejectionMessage(
      gatewayModelCallError({
        gatewayName: "GatewayInternalServerError",
        gatewayType: "internal_server_error",
        statusCode: 400,
        upstreamStatusCode: 400,
        upstreamType: "internal_server_error",
      }),
    );

    expect(summary).toEqual({
      name: "AI Gateway model request rejected",
      message: "AI Gateway rejected the model request before the agent produced a response.",
    });
  });

  it("uses nested OpenAI error.code messages when the top-level API message is generic", () => {
    const data = {
      error: {
        code: { message: "The requested model does not support this tool." },
        message: "AI_APICallError",
        type: "invalid_request_error",
      },
    };
    const summary = extractUpstreamRejectionMessage(
      directApiCallError({
        data,
        responseBody: JSON.stringify(data),
        statusCode: 400,
      }),
    );

    expect(summary).toEqual({
      name: "Model provider API error",
      message: "The requested model does not support this tool.",
    });
  });

  it("uses the direct API error message when there is no response body", () => {
    const summary = extractUpstreamRejectionMessage(
      directApiCallError({
        message: "No endpoints found for anthropic/claude-3.5-haiku",
        statusCode: 404,
      }),
    );

    expect(summary).toEqual({
      name: "Model provider API error",
      message: "No endpoints found for anthropic/claude-3.5-haiku",
    });
  });

  it("falls back to HTTP status and response body for direct generic API call errors", () => {
    const responseBody = JSON.stringify({
      error: {
        message: "AI_APICallError",
        type: "invalid_request_error",
      },
    });
    const summary = extractUpstreamRejectionMessage(
      directApiCallError({
        responseBody,
        statusCode: 400,
      }),
    );

    expect(summary).toEqual({
      name: "Model provider API error",
      message: `Model provider API request failed (HTTP 400, invalid_request_error): ${responseBody}`,
    });
  });

  it("does not promote bare parameter names from the error body to the summary", () => {
    const data = {
      error: {
        message: "Bad Request",
        type: "invalid_request_error",
        param: "input",
      },
    };
    const summary = extractUpstreamRejectionMessage(
      directApiCallError({
        data,
        responseBody: JSON.stringify(data),
        statusCode: 400,
      }),
    );

    expect(summary?.message).not.toBe("input");
    expect(summary?.message).toContain("Model provider API request failed (HTTP 400");
  });

  it("keeps the generic framing for transient upstream failures", () => {
    const summary = extractUpstreamRejectionMessage(
      gatewayModelCallError({
        gatewayName: "GatewayInternalServerError",
        gatewayType: "overloaded_error",
        statusCode: 503,
        upstreamMessage: "Service temporarily unavailable",
        upstreamStatusCode: 503,
        upstreamType: "overloaded_error",
      }),
    );

    expect(summary).toBeNull();
  });

  it("names a masked BYOK failure by the BYOK attempt even when the Gateway retry looks like a rate limit", () => {
    const err = gatewayRoutedError({
      gatewayName: "GatewayRateLimitError",
      gatewayType: "rate_limit_exceeded",
      providerAttempts: [
        {
          credentialType: "byok",
          error: "Unable to download content from the provided URL before the timeout",
          provider: "azure",
          statusCode: 400,
        },
        {
          credentialType: "system",
          error: "Rate limit exceeded",
          provider: "azure",
          statusCode: 429,
        },
      ],
      statusCode: 429,
      upstreamMessage: "Rate limit exceeded",
      upstreamType: "rate_limit_exceeded",
    });

    expect(extractUpstreamRejectionMessage(err)).toEqual({
      name: "AI Gateway model request rejected",
      message: "Unable to download content from the provided URL before the timeout",
    });
    expect(modelCallErrorInfo(err)).toEqual({
      code: "MODEL_CALL_FAILED",
      message: "Unable to download content from the provided URL before the timeout",
    });
  });

  it("preserves refused-turn cleanup on non-transient masked BYOK policy refusals and keeps catalog framing when BYOK error is blank", () => {
    const refusedByok = gatewayRoutedError({
      providerAttempts: [
        {
          credentialType: "byok",
          error: "Blocked by Azure cybersecurity policy",
          provider: "azure",
          statusCode: 400,
        },
        {
          credentialType: "system",
          error: cyberPolicyBody.message,
          provider: "azure",
          statusCode: 400,
        },
      ],
      upstreamCode: cyberPolicyBody.code,
      upstreamMessage: cyberPolicyBody.message,
      upstreamType: cyberPolicyBody.type,
    });
    const transientByok = gatewayRoutedError({
      providerAttempts: [
        {
          credentialType: "byok",
          error: "Upstream unavailable",
          provider: "azure",
          statusCode: 503,
        },
        {
          credentialType: "system",
          error: cyberPolicyBody.message,
          provider: "azure",
          statusCode: 400,
        },
      ],
      upstreamCode: cyberPolicyBody.code,
      upstreamMessage: cyberPolicyBody.message,
      upstreamType: cyberPolicyBody.type,
    });
    const blankByokError = gatewayRoutedError({
      gatewayName: "GatewayRateLimitError",
      gatewayType: "rate_limit_exceeded",
      providerAttempts: [
        { credentialType: "byok", error: "   ", provider: "azure", statusCode: 400 },
        {
          credentialType: "system",
          error: "Rate limit exceeded",
          provider: "azure",
          statusCode: 429,
        },
      ],
      statusCode: 429,
      upstreamMessage: "Rate limit exceeded",
      upstreamType: "rate_limit_exceeded",
    });

    expect(describeModelCallError(refusedByok)).toMatchObject({
      message: "Blocked by Azure cybersecurity policy",
      refused: true,
      summary: null,
    });
    expect(describeModelCallError(transientByok)).toMatchObject({
      message: "Upstream unavailable",
      refused: false,
      summary: null,
    });
    expect(describeModelCallError(blankByokError)).toMatchObject({
      message: "AI Gateway rate-limited the request.",
      summary: { id: "gateway-rate-limited" },
    });
  });
});

interface RoutedProviderAttemptInput {
  readonly credentialType: "byok" | "system";
  readonly error?: string;
  readonly provider: string;
  readonly statusCode?: number;
  readonly success?: boolean;
}

function gatewayRoutedError(input: {
  readonly gatewayName?: string;
  readonly gatewayType?: string;
  readonly modelAttempts?: readonly {
    readonly canonicalSlug?: string;
    readonly providerAttempts: readonly RoutedProviderAttemptInput[];
  }[];
  readonly omitData?: boolean;
  readonly providerAttempts?: readonly RoutedProviderAttemptInput[];
  readonly statusCode?: number;
  readonly upstreamCode?: string;
  readonly upstreamMessage?: string;
  readonly upstreamType?: string;
}): Error {
  const statusCode = input.statusCode ?? 400;
  const upstreamMessage =
    input.upstreamMessage ??
    "The encrypted content for item rs_1 could not be verified (invalid_encrypted_content).";
  const upstreamType = input.upstreamType ?? "invalid_request_error";
  const modelAttempts = input.modelAttempts ?? [{ providerAttempts: input.providerAttempts ?? [] }];
  const responseBodyValue = {
    error: {
      ...(input.upstreamCode !== undefined && { code: input.upstreamCode }),
      message: upstreamMessage,
      type: upstreamType,
    },
    generationId: "gen_byok",
    providerMetadata: {
      gateway: {
        routing: {
          modelAttemptCount: modelAttempts.length,
          modelAttempts: modelAttempts.map((attempt) => ({
            canonicalSlug: attempt.canonicalSlug ?? "openai/gpt-5",
            providerAttemptCount: attempt.providerAttempts.length,
            providerAttempts: attempt.providerAttempts.map((entry) => ({
              ...entry,
              success: entry.success ?? false,
            })),
            success: false,
          })),
        },
      },
    },
  };
  const upstream = Object.assign(new Error(upstreamMessage), {
    data: input.omitData === true ? undefined : responseBodyValue,
    isRetryable: false,
    name: "AI_APICallError",
    responseBody: JSON.stringify(responseBodyValue),
    statusCode,
  });
  return Object.assign(
    new Error(`${input.gatewayName ?? "GatewayInvalidRequestError"}: ${upstreamMessage}`, {
      cause: upstream,
    }),
    {
      generationId: "gen_byok",
      isRetryable: false,
      name: input.gatewayName ?? "GatewayInvalidRequestError",
      statusCode,
      type: input.gatewayType ?? upstreamType,
    },
  );
}

function gatewayProviderToolFailure(input: {
  readonly unsupportedTypes: readonly string[];
  readonly omitData?: boolean;
  readonly truncateResponseBody?: boolean;
}): Error {
  const providerAttempts = [
    {
      provider: "anthropic",
      credentialType: "system",
      success: false,
      error: "Service temporarily unavailable",
      statusCode: 503,
    },
    ...input.unsupportedTypes.map((type) => ({
      provider: "bedrock",
      credentialType: "system",
      success: false,
      error: `tool type '${type}' is not supported for this model`,
      statusCode: 400,
    })),
  ];

  const responseBodyValue = {
    error: {
      message: "Bad Request",
      type: "AI_APICallError",
      param: {
        error: "Bad Request",
        statusCode: 400,
        name: "AI_APICallError",
        message: "Bad Request",
        isRetryable: false,
        type: "AI_APICallError",
      },
    },
    providerMetadata: {
      gateway: {
        routing: {
          originalModelId: "anthropic/claude-opus-4.7",
          resolvedProvider: "anthropic",
          fallbacksAvailable: ["bedrock", "vertexAnthropic"],
          canonicalSlug: "anthropic/claude-opus-4.7",
          modelAttemptCount: 1,
          modelAttempts: [
            {
              canonicalSlug: "anthropic/claude-opus-4.7",
              success: false,
              providerAttemptCount: providerAttempts.length,
              providerAttempts,
            },
          ],
        },
      },
    },
  };
  const fullResponseBody = JSON.stringify(responseBodyValue);
  const responseBody =
    input.truncateResponseBody === true
      ? `${fullResponseBody.slice(0, fullResponseBody.indexOf("is not supported") + 30)}...<truncated>`
      : fullResponseBody;

  const upstream = Object.assign(new Error("[object Object]"), {
    data: input.omitData === true ? undefined : responseBodyValue,
    isRetryable: false,
    name: "AI_APICallError",
    responseBody,
    statusCode: 400,
  });
  return Object.assign(new Error("GatewayInternalServerError: Bad Request", { cause: upstream }), {
    generationId: "gen_recovery",
    isRetryable: false,
    name: "GatewayInternalServerError",
    statusCode: 400,
    type: "internal_server_error",
  });
}

describe("extractUnsupportedProviderToolTypes", () => {
  it("returns the upstream tool type from a Bedrock fallback rejection", () => {
    const error = gatewayProviderToolFailure({ unsupportedTypes: ["web_search_20250305"] });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search_20250305"]);
  });

  it("returns the upstream tool type from Bedrock's raw rejection when every host failed", () => {
    const upstream = Object.assign(new Error("Bad Request"), {
      data: {
        providerAttempts: [
          {
            error:
              "tools.0: Input tag 'web_search_20250305' found using 'type' does not match any of the expected tags: 'bash_20250124', 'custom'",
            provider: "bedrock",
          },
          { error: "Bad Request", provider: "vertexAnthropic" },
        ],
      },
    });
    const error = Object.assign(new Error("gateway", { cause: upstream }), {
      name: "GatewayInternalServerError",
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search_20250305"]);
  });

  it.each(["search_result", "web_search_result"])(
    "identifies a rejection of encrypted web search history in a %s block",
    (block) => {
      const error = Object.assign(new Error("Bad Request"), {
        responseBody: JSON.stringify({
          error: { message: `messages.1.content.1: Invalid encrypted_content in ${block} block` },
        }),
        statusCode: 400,
      });

      expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search"]);
    },
  );

  it("deduplicates when multiple providerAttempts reference the same tool type", () => {
    const error = gatewayProviderToolFailure({
      unsupportedTypes: ["web_search_20250305", "web_search_20250305"],
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search_20250305"]);
  });

  it("returns multiple types when distinct tools were rejected", () => {
    const error = gatewayProviderToolFailure({
      unsupportedTypes: ["web_search_20250305", "computer_20251022"],
    });

    expect([...extractUnsupportedProviderToolTypes(error)].sort()).toEqual([
      "computer_20251022",
      "web_search_20250305",
    ]);
  });

  it("recovers the tool type from a truncated responseBody via raw string scan", () => {
    const error = gatewayProviderToolFailure({
      unsupportedTypes: ["web_search_20250305"],
      omitData: true,
      truncateResponseBody: true,
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search_20250305"]);
  });

  it("returns empty for the ambiguous internal server error case (no tool rejection)", () => {
    const innerBody = {
      error: { message: "Bad Request", type: "internal_server_error" },
      generationId: "gen_no_tool",
    };
    const upstream = Object.assign(new Error("[object Object]"), {
      data: innerBody,
      isRetryable: false,
      name: "AI_APICallError",
      responseBody: JSON.stringify(innerBody),
      statusCode: 400,
    });
    const error = Object.assign(new Error("gateway", { cause: upstream }), {
      isRetryable: false,
      name: "GatewayInternalServerError",
      statusCode: 400,
      type: "internal_server_error",
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual([]);
  });

  it("returns empty for generic structural 4xx errors", () => {
    const error = Object.assign(new Error("invalid api key"), {
      name: "AI_APICallError",
      statusCode: 401,
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual([]);
  });

  it("returns empty for non-tool 'not supported' phrasing", () => {
    const upstream = Object.assign(new Error("[object Object]"), {
      responseBody: '{"error":{"message":"streaming is not supported for this model"}}',
      statusCode: 400,
    });
    const error = Object.assign(new Error("gateway", { cause: upstream }), {
      name: "GatewayInternalServerError",
      statusCode: 400,
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual([]);
  });

  it("returns the include value an OpenAI-compatible endpoint rejected", () => {
    const body = {
      error: {
        code: "invalid_value",
        message:
          "Invalid value: 'web_search_call.action.sources'. Supported values are: 'reasoning.encrypted_content'.",
        param: "include",
        type: "invalid_request_error",
      },
    };
    const error = Object.assign(new Error(body.error.message), {
      data: body,
      name: "AI_APICallError",
      responseBody: JSON.stringify(body),
      statusCode: 400,
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search_call.action.sources"]);
  });

  it("returns only the rejected value, not the supported values listed after it", () => {
    const upstream = Object.assign(new Error("Bad Request"), {
      responseBody: JSON.stringify({
        error: {
          message:
            "Invalid value: 'file_search_call.results'. Supported values are: 'web_search_call.action.sources'.",
          param: "include",
        },
      }),
      statusCode: 400,
    });

    expect(extractUnsupportedProviderToolTypes(upstream)).toEqual(["file_search_call.results"]);
  });

  it("returns OpenAI's web search type when AI Gateway routed it to a host without web search", () => {
    const body = {
      error: {
        message: "web search is not supported for this request",
        param: {
          message: "web search is not supported for this request",
          name: "AI_APICallError",
          statusCode: 400,
        },
        type: "AI_APICallError",
      },
    };
    const upstream = Object.assign(new Error(body.error.message), {
      data: body,
      name: "AI_APICallError",
      responseBody: JSON.stringify(body),
      statusCode: 400,
    });
    const error = Object.assign(new Error(body.error.message, { cause: upstream }), {
      name: "GatewayInternalServerError",
      statusCode: 400,
    });

    expect(extractUnsupportedProviderToolTypes(error)).toEqual(["web_search"]);
  });

  it("returns empty for plain Error and null/undefined inputs", () => {
    expect(extractUnsupportedProviderToolTypes(new Error("mystery"))).toEqual([]);
    expect(extractUnsupportedProviderToolTypes(null)).toEqual([]);
    expect(extractUnsupportedProviderToolTypes(undefined)).toEqual([]);
  });
});

describe("extractModelCallErrorDetails", () => {
  it("lifts compact Gateway diagnostics out of a huge request body", () => {
    const details = extractModelCallErrorDetails(
      gatewayModelCallError({
        gatewayName: "GatewayInternalServerError",
        gatewayType: "internal_server_error",
        statusCode: 400,
        upstreamMessage: "Bad Request",
        upstreamStatusCode: 400,
        upstreamType: "internal_server_error",
      }),
    );

    expect(details).toMatchObject({
      gatewayName: "GatewayInternalServerError",
      gatewayType: "internal_server_error",
      generationId: "gen_test",
      responseBodySnippet: expect.stringContaining("internal_server_error"),
      statusCode: 400,
      upstreamMessage: "Bad Request",
      upstreamStatusCode: 400,
      upstreamType: "internal_server_error",
    });
    expect(JSON.stringify(details)).not.toContain("large schema");
  });

  it("keeps direct API response snippets when no parsed API message is useful", () => {
    const responseBody = JSON.stringify({
      error: { message: "AI_APICallError", type: "invalid_request_error" },
    });
    const details = extractModelCallErrorDetails(
      directApiCallError({
        responseBody,
        statusCode: 400,
      }),
    );

    expect(details).toMatchObject({
      responseBodySnippet: responseBody,
      statusCode: 400,
      upstreamMessage: "AI_APICallError",
      upstreamStatusCode: 400,
      upstreamType: "invalid_request_error",
    });
  });
});

describe("isImageRejectionError", () => {
  it.each([
    {
      message:
        "messages.4.content.1.image: image dimensions exceed max allowed size for many-image requests: 3000 pixels",
      title: "Anthropic many-image pixel limit",
    },
    {
      message: "messages.0.content.0.image: image dimensions exceed max allowed size: 8000 pixels",
      title: "Anthropic single-image pixel limit",
    },
    {
      message: "At most 100 image blocks may be provided.",
      title: "Anthropic image count limit",
    },
    {
      message:
        "messages.0.content.0.image: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes",
      title: "Anthropic image byte-size limit",
    },
    {
      message: "messages.0.content.0.image: Could not process image",
      title: "unreadable image payload",
    },
  ])("recognizes $title as a recoverable image rejection", ({ message }) => {
    const responseBody = JSON.stringify({
      error: { message, type: "invalid_request_error" },
      type: "error",
    });
    const error = directApiCallError({
      message: "Bad Request",
      responseBody,
      statusCode: 400,
    });
    expect(isImageRejectionError(error)).toBe(true);
    expect(classifyModelCallError(error)).toBe("recoverable");
  });

  it("recognizes a Gateway-wrapped Anthropic rejection", () => {
    const message =
      "messages.10.content.3.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels";
    const upstream = new APICallError({
      data: { error: { message, type: "invalid_request_error" } },
      message: "Bad Request",
      requestBodyValues: {},
      statusCode: 400,
      url: "https://provider.example/v1/messages",
    });
    const error = Object.assign(new Error("Invalid request", { cause: upstream }), {
      name: "GatewayInvalidRequestError",
      statusCode: 400,
    });
    expect(isImageRejectionError(error)).toBe(true);
  });

  it("recognizes provider-neutral image rejections", () => {
    const error = directApiCallError({ message: "Invalid image_url format", statusCode: 422 });
    expect(isImageRejectionError(error)).toBe(true);
  });

  it("does not treat a policy refusal mentioning an image as an image rejection", () => {
    const message = "This image was flagged for possible cybersecurity risk.";
    const error = directApiCallError({
      data: { error: { ...cyberPolicyBody, message } },
      statusCode: 400,
    });
    expect(isImageRejectionError(error)).toBe(false);
  });

  it("does not treat an incidental image mention as an image rejection", () => {
    const error = directApiCallError({
      message: "Tool choice is required with images",
      statusCode: 400,
    });
    expect(isImageRejectionError(error)).toBe(false);
  });

  it("ignores unrelated 400 invalid_request_error responses", () => {
    const error = directApiCallError({
      message: "messages.0.content: expected string",
      responseBody: JSON.stringify({
        error: { message: "messages.0.content: expected string", type: "invalid_request_error" },
      }),
      statusCode: 400,
    });
    expect(isImageRejectionError(error)).toBe(false);
    expect(classifyModelCallError(error)).toBe("terminal");
  });

  it("populates normalized semantic facts on request_rejected ModelErrorReason", () => {
    const toolErr = toModelCallError(
      directApiCallError({
        message: "tool type 'web_search_20250305' is not supported",
        responseBody: JSON.stringify({
          error: { message: "tool type 'web_search_20250305' is not supported" },
        }),
        statusCode: 400,
      }),
    );
    expect(toolErr.reason).toEqual({
      kind: "request_rejected",
      status: 400,
      unsupportedTools: ["web_search"],
    });

    const imageErr = toModelCallError(
      directApiCallError({
        message: "Could not process image: image exceeds 5 MB maximum",
        statusCode: 400,
      }),
    );
    expect(imageErr.reason).toEqual({
      imageRejected: true,
      kind: "request_rejected",
      status: 400,
    });

    const tokensErr = toModelCallError(
      directApiCallError({
        message: "max_tokens must be less than or equal to 8192",
        statusCode: 400,
      }),
    );
    expect(tokensErr.reason).toEqual({
      kind: "request_rejected",
      maxOutputTokensLimit: 8192,
      status: 400,
    });
  });

  it("prefers retry-after-ms over retry-after regardless of header order", () => {
    const err = new APICallError({
      message: "Too many requests",
      requestBodyValues: {},
      responseHeaders: {
        "retry-after": "1",
        "retry-after-ms": "20",
      },
      statusCode: 429,
      url: "https://api.openai.com/v1/responses",
    });
    expect(extractRetryAfterMs(err)).toBe(20);
  });

  it("classifies 500 + isRetryable + invalid_request_error stream frames as terminal", () => {
    const err = new APICallError({
      isRetryable: true,
      message: "Invalid schema for function 'x'.",
      requestBodyValues: {},
      responseBody: JSON.stringify({
        error: {
          code: "invalid_value",
          message: "Invalid schema for function 'x'.",
          type: "invalid_request_error",
        },
        type: "error",
      }),
      statusCode: 500,
      url: "https://api.openai.com/v1/responses",
    });
    expect(classifyModelCallError(err)).toBe("terminal");
  });
});
