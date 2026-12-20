import { isObject } from "#shared/guards.js";

/** Web search providers that AI Gateway runs for any Gateway model. */
export const WEB_SEARCH_FALLBACK_PROVIDERS = ["exa", "parallel", "browserbase", "tako"] as const;

/**
 * Web search providers available through Vercel AI Gateway. `native` is the model vendor's own
 * hosted search, which only some vendors' models have.
 */
export const WEB_SEARCH_PROVIDERS = [...WEB_SEARCH_FALLBACK_PROVIDERS, "native"] as const;

/** A web search provider an agent can select, one of {@link WEB_SEARCH_PROVIDERS}. */
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

/**
 * A web search provider AI Gateway runs for any model, usable as a fallback; one of
 * {@link WEB_SEARCH_FALLBACK_PROVIDERS}.
 */
export type WebSearchFallbackProvider = (typeof WEB_SEARCH_FALLBACK_PROVIDERS)[number];

/** The Gateway search an agent selected, and what a model the provider can't serve uses instead. */
export interface WebSearchSelection {
  readonly provider: WebSearchProvider;
  /** Used when `provider` can't serve the model; without it, that model gets no `web_search`. */
  readonly fallback?: WebSearchFallbackProvider;
}

export const WEB_SEARCH_TOOL_KIND = "eve:web-search-tool";

/**
 * Provider-managed web search configuration.
 *
 * Export this from `agent/tools/web_search.ts` or return it from `defineDynamic()` to select the
 * AI Gateway search provider for that agent. Direct provider models continue to use their native
 * web search implementation.
 */
export interface WebSearchToolDefinition {
  readonly kind: typeof WEB_SEARCH_TOOL_KIND;
  readonly provider: WebSearchProvider;
  readonly fallback?: WebSearchFallbackProvider;
}

export const WEB_SEARCH_TOOL_NAME = "web_search";

export const WEB_SEARCH_TOOL_DESCRIPTION =
  "Search the web for real-time information. Use this to find up-to-date information about current events, recent developments, or topics that may have changed since the knowledge cutoff.";

export function isWebSearchToolDefinition(value: unknown): value is WebSearchToolDefinition {
  return isObject(value) && value.kind === WEB_SEARCH_TOOL_KIND;
}

export function assertWebSearchToolName(name: string): void {
  if (name !== WEB_SEARCH_TOOL_NAME) {
    throw new Error(
      `The webSearch() definition must be exported as "${WEB_SEARCH_TOOL_NAME}", got "${name}".`,
    );
  }
}

function readOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  message: string,
): T {
  if (typeof value !== "string") {
    throw new Error(`${message} Expected a string, got ${typeof value}.`);
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${message} Expected "${field}" to be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

export function validateWebSearchSelection(value: unknown, message: string): WebSearchSelection {
  if (!isObject(value)) {
    throw new Error(`${message} Expected an object.`);
  }
  if (value.deferred !== undefined) {
    throw new Error(
      `${message} Provider tools can't be deferred: the provider has to see their definition. Remove "deferred".`,
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "fallback" && key !== "kind" && key !== "provider") {
      throw new Error(`${message} Unknown key "${key}".`);
    }
  }
  const provider = readOneOf(value.provider, WEB_SEARCH_PROVIDERS, "provider", message);
  if (value.fallback === undefined) {
    return { provider };
  }
  if (provider !== "native") {
    throw new Error(
      `${message} "fallback" applies only to provider "native"; provider "${provider}" serves every AI Gateway model.`,
    );
  }
  const fallback = readOneOf(value.fallback, WEB_SEARCH_FALLBACK_PROVIDERS, "fallback", message);
  return { fallback, provider: "native" };
}

export function resolveWebSearchActivityLabel(input: unknown): string {
  if (input === null || typeof input !== "object") return "Search";
  const record = input as Record<string, unknown>;
  const action = record.action;
  const providerAction =
    action !== null && typeof action === "object" ? (action as Record<string, unknown>) : undefined;
  const queries = providerAction?.queries;
  const providerDetail = Array.isArray(queries)
    ? queries.find((query) => typeof query === "string")
    : (providerAction?.query ?? providerAction?.url ?? providerAction?.pattern);
  const raw =
    record.query ?? record.objective ?? record.search_query ?? record.searchQuery ?? providerDetail;
  if (typeof raw !== "string" && typeof raw !== "number") return "Search";
  const detail = String(raw).trim();
  return detail === "" ? "Search" : `Search ${detail}`;
}

export function resolveFrameworkToolFromUpstreamType(type: string): string | null {
  switch (type) {
    case WEB_SEARCH_TOOL_NAME:
    case "web_search_20250305":
    case "web_search_tool_result":
    case "web_search_call.action.sources":
      return WEB_SEARCH_TOOL_NAME;
    default:
      return null;
  }
}
