import {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_BRAND,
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
  type WebSearchProviderOptions,
  type WebSearchToolDefinition,
} from "#shared/web-search.js";
import { validateWebSearchSelectionWithOptions } from "#shared/web-search-exa.js";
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
  type WebSearchProviderOptions,
  type WebSearchToolDefinition,
};

/**
 * Configuration accepted by {@link webSearch}: the provider to use when the agent model is routed
 * through AI Gateway, plus optional per-provider settings in `providerOptions`.
 */
export type WebSearchToolInput =
  | {
      /** Selects an AI Gateway search provider with default options. */
      readonly provider: WebSearchProvider;
      readonly fallback?: never;
      readonly providerOptions?: never;
    }
  | {
      /**
       * The model vendor's own hosted search: OpenAI's for OpenAI models, Anthropic's for Claude,
       * and Google Search grounding for Gemini 3 and later.
       */
      readonly provider: "native";
      /** Provider for Gateway models without native search. Without it, they don't get `web_search`. */
      readonly fallback?: Exclude<WebSearchFallbackProvider, "exa">;
      readonly providerOptions?: never;
    }
  | {
      /**
       * The model vendor's own hosted search: OpenAI's for OpenAI models, Anthropic's for Claude,
       * and Google Search grounding for Gemini 3 and later.
       */
      readonly provider: "native";
      /** Uses Exa Search for Gateway models without native search. */
      readonly fallback: "exa";
      /** Per-provider options forwarded to the matching search backend when it runs. */
      readonly providerOptions?: Pick<WebSearchProviderOptions, "exa">;
    }
  | {
      /** Uses Exa Search through AI Gateway for any Gateway model. */
      readonly provider: "exa";
      readonly fallback?: never;
      /** Per-provider options forwarded to AI Gateway's Exa Search tool. */
      readonly providerOptions?: Pick<WebSearchProviderOptions, "exa">;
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
 *   providerOptions: {
 *     exa: { numResults: 5, contents: { highlights: { maxCharacters: 500 } } },
 *   },
 * });
 * ```
 */
export function webSearch(input: WebSearchToolInput): WebSearchToolDefinition {
  const selection = validateWebSearchSelectionWithOptions(
    { ...input, kind: WEB_SEARCH_TOOL_KIND },
    "Invalid webSearch():",
  );
  const definition: WebSearchToolDefinition = frameworkTool({
    kind: WEB_SEARCH_TOOL_KIND,
    provider: selection.provider,
    ...(selection.fallback !== undefined && { fallback: selection.fallback }),
    ...(selection.providerOptions !== undefined && {
      providerOptions: selection.providerOptions,
    }),
  });
  Object.defineProperty(definition, WEB_SEARCH_TOOL_BRAND, { value: true });
  return definition;
}

export const defaultWebSearch = webSearch({ provider: "parallel" });

export default defaultWebSearch;
