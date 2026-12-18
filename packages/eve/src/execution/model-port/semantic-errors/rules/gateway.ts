import {
  allOf,
  anyOf,
  codeIs,
  messageIs,
  messageMatches,
  nameIs,
  statusCodeIs,
  typeIs,
  type LinkPredicate,
  type SemanticErrorRule,
} from "../rule.js";

const GATEWAY_AUTH_FAILURE_SUMMARY_NAME = "AI Gateway authentication failed";

function textMatches(pattern: RegExp): LinkPredicate {
  return (link) =>
    pattern.test(link.message) ||
    (link.bodyMessage !== undefined && pattern.test(link.bodyMessage));
}

const gatewayBudgetFailure = anyOf(typeIs("quota_for_entity_exceeded"), statusCodeIs(402));

const gatewayAuthenticationFailure = anyOf(
  nameIs("GatewayAuthenticationError"),
  typeIs("authentication_error"),
  messageMatches(/AI Gateway authentication/i),
);

export const GATEWAY_RULES: readonly SemanticErrorRule[] = [
  {
    id: "gateway-billing-required",
    name: "AI Gateway billing setup required",
    tags: ["gateway", "config", "recoverable"],
    when: messageMatches(/AI Gateway requires a valid credit card on file/),
    message: (link) => link.message,
    hint: "Add a valid credit card or credits in the Vercel dashboard, then retry.",
  },
  {
    id: "gateway-credit-check-throttled",
    name: "AI Gateway credit check throttled",
    tags: ["gateway", "transient"],
    when: messageMatches(/credit balance verification is temporarily throttled/i),
    message: "AI Gateway temporarily throttled its credit balance check.",
    hint: "Retries are automatic; if it persists, wait a moment and retry.",
  },
  {
    id: "gateway-credit-exhausted",
    name: "AI Gateway credit balance exhausted",
    tags: ["gateway", "config", "recoverable"],
    when: anyOf(
      typeIs("insufficient_funds"),
      messageMatches(/A positive credit balance is required/i),
    ),
    message: "AI Gateway requires a positive credit balance to process requests.",
    hint: "Add credits in the Vercel dashboard, then retry.",
  },
  {
    id: "gateway-user-budget-exhausted",
    name: "AI Gateway user budget exceeded",
    tags: ["gateway", "config", "recoverable"],
    when: allOf(gatewayBudgetFailure, textMatches(/User budget exceeded/i)),
    message: "Your AI Gateway user budget has been exceeded.",
    hint: "Ask a team owner or AI Gateway Budget Manager to increase your user budget, then retry.",
  },
  {
    id: "gateway-team-budget-exhausted",
    name: "AI Gateway team budget exceeded",
    tags: ["gateway", "config", "recoverable"],
    when: allOf(gatewayBudgetFailure, textMatches(/Team budget exceeded/i)),
    message: "The AI Gateway team budget has been exceeded.",
    hint: "Ask your administrator to increase the team budget, then retry.",
  },
  {
    id: "gateway-project-budget-exhausted",
    name: "AI Gateway project budget exceeded",
    tags: ["gateway", "config", "recoverable"],
    when: allOf(gatewayBudgetFailure, textMatches(/Project budget exceeded/i)),
    message: "The AI Gateway project budget has been exceeded.",
    hint: "Ask your administrator to increase the project budget, then retry.",
  },
  {
    id: "gateway-api-key-budget-exhausted",
    name: "AI Gateway API key budget exceeded",
    tags: ["gateway", "config", "recoverable"],
    when: allOf(gatewayBudgetFailure, textMatches(/API key budget exceeded/i)),
    message: "The AI Gateway API key budget has been exceeded.",
    hint: "Increase the API key budget in the Vercel dashboard or switch to another key, then retry.",
  },
  {
    id: "gateway-budget-exhausted",
    name: "AI Gateway budget exceeded",
    tags: ["gateway", "config", "recoverable"],
    when: typeIs("quota_for_entity_exceeded"),
    message: "An AI Gateway budget has been exceeded.",
    hint: "Check your AI Gateway budgets in the Vercel dashboard or ask an administrator to increase the limit, then retry.",
  },
  {
    id: "gateway-free-tier-model-restricted",
    name: "Model unavailable on AI Gateway free tier",
    tags: ["gateway", "config", "recoverable"],
    when: messageMatches(/Free tier users do not have access to this model/),
    message: (link) => link.message,
    hint: "Switch to a model available on the free tier or upgrade your Vercel plan, then retry.",
  },
  {
    id: "gateway-free-tier-rate-limited",
    name: "AI Gateway free tier rate limit exceeded",
    tags: ["gateway", "recoverable"],
    when: messageMatches(/Free tier requests on this model are rate-limited/),
    message: (link) => link.message,
    hint: "Wait for the free-tier limit to reset or upgrade your Vercel plan, then retry.",
  },
  {
    id: "gateway-policy-refused",
    name: "AI Gateway policy refused the request",
    tags: ["gateway"],
    when: typeIs("no_providers_available", "access_policy_denied"),
    message: (link) => link.bodyMessage ?? link.message,
    hint: "Switch to a model or provider the team's AI Gateway settings allow, or ask a team owner to change them.",
  },
  {
    id: "gateway-auth-invalid-api-key",
    name: GATEWAY_AUTH_FAILURE_SUMMARY_NAME,
    tags: ["gateway", "config"],
    when: allOf(gatewayAuthenticationFailure, messageMatches(/Invalid API key/i)),
    message: "AI Gateway rejected the provided API key.",
    hint: "Update or unset `AI_GATEWAY_API_KEY` (check your shell profile if you did not set it for this project) — manage keys at https://vercel.com/dashboard/ai/api-keys. Unsetting it falls back to OIDC via `eve link`.",
  },
  {
    id: "gateway-auth-invalid-oidc-token",
    name: GATEWAY_AUTH_FAILURE_SUMMARY_NAME,
    tags: ["gateway", "config"],
    when: allOf(gatewayAuthenticationFailure, messageMatches(/Invalid OIDC token/i)),
    message: "AI Gateway rejected the OIDC token.",
    hint: "Run `eve link` to refresh `VERCEL_OIDC_TOKEN` in `.env.local`, or set `AI_GATEWAY_API_KEY` — create a key at https://vercel.com/dashboard/ai/api-keys.",
  },
  {
    id: "gateway-auth-missing-credentials",
    name: GATEWAY_AUTH_FAILURE_SUMMARY_NAME,
    tags: ["gateway", "config"],
    when: gatewayAuthenticationFailure,
    message: "AI Gateway received no credentials.",
    hint: "Run `eve link` to populate `VERCEL_OIDC_TOKEN`, or set `AI_GATEWAY_API_KEY` — create a key at https://vercel.com/dashboard/ai/api-keys.",
  },
  {
    id: "model-not-found",
    name: "Model not found",
    tags: ["gateway", "config"],
    when: anyOf(
      nameIs("GatewayModelNotFoundError", "AI_NoSuchModelError"),
      typeIs("model_not_found"),
    ),
    message: "The requested model is not available.",
    hint: "Check the model id in `agent.ts` (`model:`) or switch models with `/model` in `eve dev` — browse available models at https://vercel.com/ai-gateway/models.",
  },
  {
    id: "gateway-rate-limited",
    name: "AI Gateway rate limit exceeded",
    tags: ["gateway", "transient"],
    when: anyOf(nameIs("GatewayRateLimitError"), typeIs("rate_limit_exceeded")),
    message: "AI Gateway rate-limited the request.",
    hint: "Retries are automatic; if it persists, reduce request volume or review your plan limits at https://vercel.com/ai-gateway.",
  },
  {
    id: "gateway-upstream-unavailable",
    name: "Model provider unavailable",
    tags: ["gateway", "transient"],
    when: anyOf(nameIs("GatewayTimeoutError"), typeIs("timeout_error", "overloaded_error")),
    message: "The model provider is overloaded or timing out upstream of AI Gateway.",
    hint: "This is transient — retry shortly, or switch models with `/model` in `eve dev`.",
  },
  {
    id: "gateway-stream-timeout",
    name: "AI Gateway stream timed out",
    tags: ["gateway", "transient"],
    when: codeIs("gateway_stream_timeout"),
    message: "AI Gateway ended the model stream before the response finished.",
    hint: "eve already retried the request. Split the task into smaller turns, or switch models with `/model` in `eve dev`.",
  },
  {
    id: "gateway-stream-terminated",
    name: "AI Gateway stream terminated",
    tags: ["gateway", "transient"],
    when: anyOf(
      codeIs("gateway_stream_terminated"),
      messageIs("Upstream stream ended before terminal chunk"),
    ),
    message: "AI Gateway's stream from the model provider ended before the response finished.",
  },
];
