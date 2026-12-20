import {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
  WEB_SEARCH_TOOL_KIND,
  type WebSearchFallbackProvider,
  type WebSearchProvider,
  type WebSearchToolDefinition,
} from "#shared/web-search.js";
import { frameworkTool } from "./framework-tool.js";

export {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
  type WebSearchFallbackProvider,
  type WebSearchProvider,
  type WebSearchToolDefinition,
};

/**
 * Configuration accepted by {@link webSearch}: the provider to use when the agent model is routed
 * through AI Gateway.
 */
export type WebSearchToolInput =
  | {
      /**
       * The model vendor's own hosted search: OpenAI's for OpenAI models, Anthropic's for Claude,
       * and Google Search grounding for Gemini 3 and later.
       */
      readonly provider: "native";
      /** Provider for Gateway models without native search. Without it, they don't get `web_search`. */
      readonly fallback?: WebSearchFallbackProvider;
    }
  | {
      /** A search provider that AI Gateway runs for any Gateway model. */
      readonly provider: WebSearchFallbackProvider;
      readonly fallback?: never;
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
 * export default webSearch({ provider: "exa" });
 * ```
 */
export function webSearch(input: WebSearchToolInput): WebSearchToolDefinition {
  return frameworkTool({
    kind: WEB_SEARCH_TOOL_KIND,
    provider: input.provider,
    ...(input.fallback !== undefined && { fallback: input.fallback }),
  });
}

export const defaultWebSearch = webSearch({ provider: "parallel" });

export default defaultWebSearch;
