import "#runtime/register-eve-host.js";
import { describe, expect, it } from "vitest";

import { summarizeKnownError } from "./index.js";
import { allOf, anyOf, codeIs, evaluateSemanticErrorRules, messageIs, nameIs } from "./rule.js";
import { extractErrorSignals } from "./signals.js";

function named(name: string, message: string, extra?: Record<string, unknown>): Error {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, extra);
}

function gatewayUpstreamBillingError(type: string | undefined, message: string): Error {
  const body = { error: { message, type } };
  const upstream = Object.assign(new Error("[object Object]"), {
    data: body,
    name: "AI_APICallError",
    responseBody: JSON.stringify(body),
    statusCode: 402,
  });
  return Object.assign(new Error(message, { cause: upstream }), {
    name: "GatewayInternalServerError",
    statusCode: 402,
    type: "internal_server_error",
  });
}

describe("summarizeKnownError (catalog table)", () => {
  const cases: readonly {
    readonly title: string;
    readonly error: unknown;
    readonly id: string;
  }[] = [
    {
      title: "gateway billing setup required",
      error: named(
        "GatewayInvalidRequestError",
        "AI Gateway requires a valid credit card on file to service requests.",
      ),
      id: "gateway-billing-required",
    },
    {
      title: "gateway credit balance exhausted by upstream type",
      error: gatewayUpstreamBillingError(
        "insufficient_funds",
        "A positive credit balance is required for all requests, including BYOK, so fallback providers remain available.",
      ),
      id: "gateway-credit-exhausted",
    },
    {
      title: "gateway credit balance check throttled despite insufficient_funds",
      error: gatewayUpstreamBillingError(
        "insufficient_funds",
        "AI Gateway credit balance verification is temporarily throttled. Please retry shortly.",
      ),
      id: "gateway-credit-check-throttled",
    },
    {
      title: "gateway user budget exhausted by upstream type and message",
      error: gatewayUpstreamBillingError(
        "quota_for_entity_exceeded",
        "User budget exceeded. Current spend: $50.01, limit: $50.00.",
      ),
      id: "gateway-user-budget-exhausted",
    },
    {
      title: "gateway user budget exhausted when message only appears in response body",
      error: Object.assign(new Error("[object Object]"), {
        data: {
          error: {
            message: "User budget exceeded. Current spend: $50.01, limit: $50.00.",
            type: "quota_for_entity_exceeded",
          },
        },
        name: "AI_APICallError",
        statusCode: 402,
      }),
      id: "gateway-user-budget-exhausted",
    },
    {
      title: "gateway team budget exhausted by upstream type and message",
      error: gatewayUpstreamBillingError(
        "quota_for_entity_exceeded",
        "Team budget exceeded. Current spend: $500.01, limit: $500.00.",
      ),
      id: "gateway-team-budget-exhausted",
    },
    {
      title: "gateway project budget exhausted by upstream type",
      error: gatewayUpstreamBillingError(
        "quota_for_entity_exceeded",
        "Project budget exceeded. Current spend: $1.01, limit: $1.00. Please contact your administrator to increase the budget.",
      ),
      id: "gateway-project-budget-exhausted",
    },
    {
      title: "gateway api key budget exhausted by upstream type",
      error: gatewayUpstreamBillingError(
        "quota_for_entity_exceeded",
        "API key budget exceeded. Current spend: $10.01, limit: $10.00.",
      ),
      id: "gateway-api-key-budget-exhausted",
    },
    {
      title: "gateway unspecified entity budget exhausted by upstream type",
      error: gatewayUpstreamBillingError(
        "quota_for_entity_exceeded",
        "Budget limit reached for this entity.",
      ),
      id: "gateway-budget-exhausted",
    },
    {
      title: "gateway credit balance exhausted by message fallback",
      error: gatewayUpstreamBillingError(
        undefined,
        "A positive credit balance is required for all requests, including BYOK, so fallback providers remain available.",
      ),
      id: "gateway-credit-exhausted",
    },
    {
      title: "gateway user budget exhausted by message fallback",
      error: gatewayUpstreamBillingError(
        undefined,
        "User budget exceeded. Current spend: $50.01, limit: $50.00.",
      ),
      id: "gateway-user-budget-exhausted",
    },
    {
      title: "gateway team budget exhausted by message fallback",
      error: gatewayUpstreamBillingError(
        undefined,
        "Team budget exceeded. Current spend: $500.01, limit: $500.00.",
      ),
      id: "gateway-team-budget-exhausted",
    },
    {
      title: "gateway project budget exhausted by message fallback",
      error: gatewayUpstreamBillingError(
        undefined,
        "Project budget exceeded. Current spend: $1.01, limit: $1.00. Please contact your administrator to increase the budget.",
      ),
      id: "gateway-project-budget-exhausted",
    },
    {
      title: "gateway free-tier model restriction",
      error: named(
        "GatewayInvalidRequestError",
        "Model call failed: Free tier users do not have access to this model.",
      ),
      id: "gateway-free-tier-model-restricted",
    },
    {
      title: "gateway policy refusal by upstream type",
      error: gatewayUpstreamBillingError(
        "no_providers_available",
        "Your team (acme-test) has restricted access to this provider.",
      ),
      id: "gateway-policy-refused",
    },
    {
      title: "gateway free-tier model rate limit",
      error: named(
        "GatewayInvalidRequestError",
        "Model call failed: Free tier requests on this model are rate-limited.",
      ),
      id: "gateway-free-tier-rate-limited",
    },
    {
      title: "gateway invalid api key",
      error: named(
        "GatewayAuthenticationError",
        "AI Gateway authentication failed: Invalid API key provided.",
      ),
      id: "gateway-auth-invalid-api-key",
    },
    {
      title: "gateway invalid oidc token",
      error: named(
        "GatewayAuthenticationError",
        "AI Gateway authentication failed: Invalid OIDC token.",
      ),
      id: "gateway-auth-invalid-oidc-token",
    },
    {
      title: "gateway auth without a recognizable variant",
      error: named(
        "GatewayAuthenticationError",
        "AI Gateway authentication failed: No authentication provided.",
      ),
      id: "gateway-auth-missing-credentials",
    },
    {
      title: "gateway model not found by name",
      error: named("GatewayModelNotFoundError", "model not found"),
      id: "model-not-found",
    },
    {
      title: "model not found by gateway body type",
      error: Object.assign(new Error("bad request"), { type: "model_not_found" }),
      id: "model-not-found",
    },
    {
      title: "ai sdk unknown model id",
      error: named("AI_NoSuchModelError", "no such model"),
      id: "model-not-found",
    },
    {
      title: "gateway rate limit",
      error: named("GatewayRateLimitError", "rate limited"),
      id: "gateway-rate-limited",
    },
    {
      title: "gateway upstream overloaded",
      error: Object.assign(new Error("overloaded"), { type: "overloaded_error" }),
      id: "gateway-upstream-unavailable",
    },
    {
      title: "gateway stream timeout",
      error: new Error("Stream exceeded maximum duration before function timeout", {
        cause: {
          code: "gateway_stream_timeout",
          message: "Stream exceeded maximum duration before function timeout",
          origin: "gateway",
        },
      }),
      id: "gateway-stream-timeout",
    },
    {
      title: "gateway stream terminated before its finish",
      error: new Error("Upstream stream ended before terminal chunk", {
        cause: {
          code: "gateway_stream_terminated",
          message: "Upstream stream ended before terminal chunk",
          origin: "gateway",
        },
      }),
      id: "gateway-stream-terminated",
    },
    {
      title: "gateway stream terminated without its code",
      error: new Error("Upstream stream ended before terminal chunk"),
      id: "gateway-stream-terminated",
    },
    {
      title: "provider api key missing",
      error: named("LoadAPIKeyError", "OpenAI API key is missing."),
      id: "model-provider-api-key-missing",
    },
    {
      title: "empty model response",
      error: named(
        "EmptyModelResponseError",
        "The model did not return a response. Please try again.",
      ),
      id: "empty-model-response",
    },
    {
      title: "content-filtered model response",
      error: named(
        "ContentFilteredModelResponseError",
        "The model provider filtered this response.",
      ),
      id: "model-response-content-filtered",
    },
    {
      title: "cybersecurity policy refusal",
      error: named(
        "AI_StreamProviderError",
        "This content was flagged for possible cybersecurity risk.",
        {
          code: "cyber_policy",
          statusCode: 400,
          type: "invalid_request",
        },
      ),
      id: "model-request-cyber-policy-refused",
    },
    {
      title: "biological policy refusal",
      error: named(
        "AI_StreamProviderError",
        "This content was flagged for possible biological risk.",
        {
          code: "bio_policy",
          statusCode: 400,
          type: "invalid_request",
        },
      ),
      id: "model-request-bio-policy-refused",
    },
    {
      title: "invalid prompt usage policy refusal",
      error: named(
        "AI_StreamProviderError",
        "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
        {
          code: "invalid_prompt",
          statusCode: 400,
          type: "invalid_request_error",
        },
      ),
      id: "model-request-invalid-prompt-refused",
    },
    {
      title: "prompt content filter refusal",
      error: named("AI_StreamProviderError", "The response was filtered", {
        code: "content_filter",
        statusCode: 400,
      }),
      id: "model-request-content-filter-refused",
    },
    {
      title: "unsupported model capability",
      error: named("AI_UnsupportedFunctionalityError", "tool type not supported"),
      id: "model-capability-unsupported",
    },
    {
      title: "workflow store version mismatch",
      error: named("NewerSchemaError", "database was written by a newer version"),
      id: "workflow-store-version-mismatch",
    },
    {
      title: "workflow store inaccessible",
      error: named("DataDirAccessError", "EACCES"),
      id: "workflow-store-inaccessible",
    },
    {
      title: "workflow replay divergence",
      error: named("ReplayDivergenceError", "replay diverged at step 3"),
      id: "workflow-replay-divergence",
    },
    {
      title: "workflow event log corrupted",
      error: named("CorruptedEventLogError", "corrupted"),
      id: "workflow-event-log-corrupted",
    },
    {
      title: "workflow run not found",
      error: named("WorkflowRunNotFoundError", "wrun_x not found"),
      id: "workflow-run-not-found",
    },
    {
      title: "docker cli missing",
      error: named("DockerUnavailableError", "Docker CLI not found. Install Docker Desktop."),
      id: "sandbox-docker-cli-missing",
    },
    {
      title: "docker daemon unreachable",
      error: named(
        "DockerDaemonUnavailableError",
        "The Docker sandbox backend requires a running Docker daemon.",
      ),
      id: "sandbox-docker-daemon-unreachable",
    },
    {
      title: "port in use",
      error: Object.assign(new Error("listen EADDRINUSE: address already in use"), {
        code: "EADDRINUSE",
      }),
      id: "port-already-in-use",
    },
    {
      title: "disk full",
      error: Object.assign(new Error("write failed"), { code: "ENOSPC" }),
      id: "disk-full",
    },
    {
      title: "network failure by code on the cause chain",
      error: new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3000"), {
          code: "ECONNREFUSED",
        }),
      }),
      id: "network-request-failed",
    },
    {
      title: "bare fetch failure without a structured code",
      error: new TypeError("fetch failed"),
      id: "network-request-failed",
    },
    {
      title: "undici body timeout on the cause chain",
      error: new TypeError("terminated", {
        cause: Object.assign(new Error("Body Timeout Error"), {
          code: "UND_ERR_BODY_TIMEOUT",
        }),
      }),
      id: "network-request-failed",
    },
    {
      title: "undici headers timeout on the cause chain",
      error: new TypeError("request aborted", {
        cause: Object.assign(new Error("Headers Timeout Error"), {
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      }),
      id: "network-request-failed",
    },
    {
      title: "bare undici termination without a structured code",
      error: new TypeError("terminated"),
      id: "network-request-failed",
    },
  ];

  for (const testCase of cases) {
    it(`classifies ${testCase.title}`, () => {
      expect(summarizeKnownError(testCase.error)?.id).toBe(testCase.id);
    });
  }

  it.each([
    "AI Gateway requires a valid credit card on file to service requests.",
    "Model call failed: Free tier users do not have access to this model.",
    "Model call failed: Free tier requests on this model are rate-limited.",
  ])("preserves recoverable AI Gateway messages", (message) => {
    expect(summarizeKnownError(named("GatewayInvalidRequestError", message))?.message).toBe(
      message,
    );
  });

  it("prefers the structured code as network evidence over the generic wrapper message", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3000"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(summarizeKnownError(error)?.message).toContain("ECONNREFUSED");
  });

  it("splits what happened (message) from what to do (hint)", () => {
    const summary = summarizeKnownError(
      named("GatewayAuthenticationError", "AI Gateway authentication failed: Invalid API key."),
    );
    expect(summary?.message).toBe("AI Gateway rejected the provided API key.");
    expect(summary?.hint).toContain("AI_GATEWAY_API_KEY");
    expect(summary?.message).not.toContain("AI_GATEWAY_API_KEY");
  });

  it("passes structured hints authored at the throw site through", () => {
    const summary = summarizeKnownError(
      named("DockerUnavailableError", "the `docker` CLI was not found.", {
        hint: "Install and start Docker Desktop.",
      }),
    );
    expect(summary?.message).toBe("the `docker` CLI was not found.");
    expect(summary?.hint).toBe("Install and start Docker Desktop.");
  });

  it("matches plain-object throwables that crossed a workflow step boundary", () => {
    const summary = summarizeKnownError({
      name: "NewerSchemaError",
      message: "written by a newer version",
    });
    expect(summary?.id).toBe("workflow-store-version-mismatch");
  });

  it("requires exact message equality, never containment", () => {
    expect(summarizeKnownError(new Error("upstream fetch failed for user 42"))).toBeNull();
    expect(summarizeKnownError(new Error("upstream terminated unexpectedly"))).toBeNull();
    expect(summarizeKnownError(new Error("network configuration invalid"))).toBeNull();
  });

  it("returns null for unrecognized errors and non-error throwables", () => {
    expect(summarizeKnownError(new Error("something else went wrong"))).toBeNull();
    expect(summarizeKnownError(new Error("Team budget exceeded in custom hook"))).toBeNull();
    expect(summarizeKnownError("string throw")).toBeNull();
    expect(summarizeKnownError(null)).toBeNull();
    expect(summarizeKnownError(undefined)).toBeNull();
  });
});

describe("summary tags", () => {
  it("carries the rule's recovery judgment so classifiers need no second registry", () => {
    expect(
      summarizeKnownError(named("GatewayModelNotFoundError", "model not found"))?.tags,
    ).toContain("config");
    expect(summarizeKnownError(named("GatewayRateLimitError", "rate limited"))?.tags).toContain(
      "transient",
    );
    expect(summarizeKnownError(new TypeError("fetch failed"))?.tags).toContain("transient");
    expect(summarizeKnownError(new TypeError("terminated"))?.tags).toContain("transient");
  });
});

describe("rule engine", () => {
  it("evaluates rules in order, first match wins, on any chain link", () => {
    const signals = extractErrorSignals(
      new Error("outer", { cause: Object.assign(new Error("inner"), { code: "X" }) }),
    );
    const summary = evaluateSemanticErrorRules(
      [
        { id: "second", name: "b", tags: ["system"], when: codeIs("X"), message: "late" },
        { id: "first", name: "a", tags: ["system"], when: codeIs("X"), message: "never wins" },
      ],
      signals,
    );
    expect(summary).toEqual({ id: "second", name: "b", tags: ["system"], message: "late" });
  });

  it("allOf requires all predicates on the same link", () => {
    const signals = extractErrorSignals(named("Split", "outer", { cause: new Error("target") }));
    const rule = {
      id: "x",
      name: "x",
      tags: ["system"] as const,
      when: allOf(nameIs("Split"), messageIs("target")),
      message: "m",
    };
    expect(evaluateSemanticErrorRules([rule], signals)).toBeNull();
  });

  it("anyOf matches when either predicate holds", () => {
    const predicate = anyOf(nameIs("A"), codeIs("B"));
    expect(predicate({ message: "", name: "A" })).toBe(true);
    expect(predicate({ message: "", code: "B" })).toBe(true);
    expect(predicate({ message: "" })).toBe(false);
  });
});
