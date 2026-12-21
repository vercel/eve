import {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
  WEB_SEARCH_TOOL_KIND,
  type WebSearchExaCategory,
  type WebSearchExaContentsOptions,
  type WebSearchExaExtrasOptions,
  type WebSearchExaHighlightsOptions,
  type WebSearchExaOptions,
  type WebSearchExaTextOptions,
  type WebSearchExaTextSection,
  type WebSearchExaTextVerbosity,
  type WebSearchExaType,
  type WebSearchFallbackProvider,
  type WebSearchProvider,
  type WebSearchToolDefinition,
} from "#shared/web-search.js";
import { validateWebSearchExaOptions } from "#shared/web-search-exa.js";
import { frameworkTool } from "./framework-tool.js";

export {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
  type WebSearchExaCategory,
  type WebSearchExaContentsOptions,
  type WebSearchExaExtrasOptions,
  type WebSearchExaHighlightsOptions,
  type WebSearchExaOptions,
  type WebSearchExaTextOptions,
  type WebSearchExaTextSection,
  type WebSearchExaTextVerbosity,
  type WebSearchExaType,
  type WebSearchFallbackProvider,
  type WebSearchProvider,
  type WebSearchToolDefinition,
};

/**
 * Configuration accepted by {@link webSearch}: the provider to use when the agent model is routed
 * through AI Gateway, plus optional provider-specific settings.
 */
export type WebSearchToolInput =
  | {
      /** Selects an AI Gateway search provider with default options. */
      readonly provider: WebSearchProvider;
      readonly fallback?: never;
      readonly exa?: never;
    }
  | {
      /**
       * The model vendor's own hosted search: OpenAI's for OpenAI models, Anthropic's for Claude,
       * and Google Search grounding for Gemini 3 and later.
       */
      readonly provider: "native";
      /** Provider for Gateway models without native search. Without it, they don't get `web_search`. */
      readonly fallback?: Exclude<WebSearchFallbackProvider, "exa">;
      readonly exa?: never;
    }
  | {
      /**
       * The model vendor's own hosted search: OpenAI's for OpenAI models, Anthropic's for Claude,
       * and Google Search grounding for Gemini 3 and later.
       */
      readonly provider: "native";
      /** Uses Exa Search for Gateway models without native search. */
      readonly fallback: "exa";
      /** Exa Search options forwarded to AI Gateway when the `"exa"` fallback runs. */
      readonly exa?: WebSearchExaOptions;
    }
  | {
      /** Uses Exa Search through AI Gateway for any Gateway model. */
      readonly provider: "exa";
      readonly fallback?: never;
      /** Exa Search options forwarded to AI Gateway. Overrides eve's defaults when provided. */
      readonly exa?: WebSearchExaOptions;
    };

/**
 * Configures the framework-provided `web_search` tool.
 *
 * When no configuration file is present, eve uses Parallel for AI Gateway
 * models. Export this from `agent/tools/web_search.ts` or return it from
 * `defineDynamic()` to gate or switch search providers per turn.
 *
 * @example
 * ```ts
 * // agent/tools/web_search.ts
 * import { webSearch } from "eve/tools/web_search";
 *
 * export default webSearch({
 *   provider: "exa",
 *   exa: { numResults: 5, contents: { highlights: { maxCharacters: 500 } } },
 * });
 * ```
 */
export function webSearch(input: WebSearchToolInput): WebSearchToolDefinition {
  const exa =
    input.exa !== undefined
      ? validateWebSearchExaOptions(input.exa, "Invalid webSearch():")
      : undefined;
  return frameworkTool({
    kind: WEB_SEARCH_TOOL_KIND,
    provider: input.provider,
    ...(input.fallback !== undefined && { fallback: input.fallback }),
    ...(exa !== undefined && { exa }),
  });
}

export const defaultWebSearch = webSearch({ provider: "parallel" });

export default defaultWebSearch;
