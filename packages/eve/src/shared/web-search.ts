import { isObject } from "#shared/guards.js";
import type { WebSearchProviderOptions } from "#shared/web-search-exa.js";

export type {
  WebSearchExaCategory,
  WebSearchExaContentsOptions,
  WebSearchExaExtrasOptions,
  WebSearchExaHighlightsOptions,
  WebSearchExaOptions,
  WebSearchExaTextOptions,
  WebSearchExaTextSection,
  WebSearchExaTextVerbosity,
  WebSearchExaType,
  WebSearchProviderOptions,
} from "#shared/web-search-exa.js";

/** Web search providers that AI Gateway runs for any Gateway model. */
export const WEB_SEARCH_FALLBACK_PROVIDERS = ["exa", "parallel", "browserbase", "tako"] as const;

/**
 * Web search providers available through Vercel AI Gateway. `native` is the model vendor's own
 * hosted search, which only some vendors' models have.
 */
export const WEB_SEARCH_PROVIDERS = ["exa", "parallel", "browserbase", "tako", "native"] as const;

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
  /** Per-provider options forwarded to the matching search backend when it runs. */
  readonly providerOptions?: WebSearchProviderOptions;
}

export const WEB_SEARCH_TOOL_KIND = "eve:web-search-tool";

export const WEB_SEARCH_TOOL_BRAND: symbol = Symbol.for("eve:web-search-tool-brand");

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
  /** Per-provider options forwarded to the matching search backend when it runs. */
  readonly providerOptions?: WebSearchProviderOptions;
}

export const WEB_SEARCH_TOOL_NAME = "web_search";

export const WEB_SEARCH_TOOL_DESCRIPTION =
  "Search the web for real-time information. Use this to find up-to-date information about current events, recent developments, or topics that may have changed since the knowledge cutoff.";

export function isWebSearchToolDefinition(value: unknown): value is WebSearchToolDefinition {
  return isObject(value) && value.kind === WEB_SEARCH_TOOL_KIND;
}

export function isBrandedWebSearchTool(value: unknown): value is WebSearchToolDefinition {
  return isWebSearchToolDefinition(value) && Reflect.get(value, WEB_SEARCH_TOOL_BRAND) === true;
}

export function assertWebSearchToolName(name: string): void {
  if (name !== WEB_SEARCH_TOOL_NAME) {
    throw new Error(
      `The webSearch() definition must be exported as "${WEB_SEARCH_TOOL_NAME}", got "${name}".`,
    );
  }
}

export function validateWebSearchSelection(value: unknown, message: string): WebSearchSelection {
  function fail(detail: string): never {
    throw new Error(`${message} ${detail}`);
  }
  function oneOf<const T extends string>(
    candidate: unknown,
    allowed: readonly T[],
    field: string,
  ): T {
    if (typeof candidate !== "string") fail(`Expected a string, got ${typeof candidate}.`);
    if (!(allowed as readonly string[]).includes(candidate)) {
      fail(`Expected "${field}" to be one of: ${allowed.join(", ")}.`);
    }
    return candidate as T;
  }
  if (!isObject(value)) fail("Expected an object.");
  const { deferred, fallback, provider: rawProvider, providerOptions } = value;
  if (deferred !== undefined) {
    fail(
      'Provider tools can\'t be deferred: the provider has to see their definition. Remove "deferred".',
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "fallback" && key !== "kind" && key !== "provider" && key !== "providerOptions") {
      fail(`Unknown key "${key}".`);
    }
  }
  const provider = oneOf(rawProvider, WEB_SEARCH_PROVIDERS, "provider");
  const selection: {
    fallback?: WebSearchFallbackProvider;
    provider: WebSearchProvider;
    providerOptions?: WebSearchProviderOptions;
  } = { provider };
  if (fallback !== undefined) {
    if (provider !== "native") {
      fail(
        `"fallback" applies only to provider "native"; provider "${provider}" serves every AI Gateway model.`,
      );
    }
    selection.fallback = oneOf(fallback, WEB_SEARCH_FALLBACK_PROVIDERS, "fallback");
  }
  if (providerOptions !== undefined) {
    if (!isObject(providerOptions)) fail('Expected "providerOptions" to be an object.');
    if (Object.keys(providerOptions).length > 0) {
      selection.providerOptions = providerOptions as WebSearchProviderOptions;
    }
  }
  return selection;
}

export function resolveWebSearchActivityLabel(input: unknown): string {
  if (!isObject(input)) return "Search";
  const providerAction = isObject(input.action) ? input.action : undefined;
  const queries = providerAction?.queries;
  const providerDetail = Array.isArray(queries)
    ? queries.find((query) => typeof query === "string")
    : (providerAction?.query ?? providerAction?.url ?? providerAction?.pattern);
  const raw =
    input.query ?? input.objective ?? input.search_query ?? input.searchQuery ?? providerDetail;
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
