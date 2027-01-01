import { jsonSchema, type gateway as aiGateway, type JSONSchema7, type ToolSet } from "ai";

import { builtinProviderTools } from "#execution/model-port/builtin-provider-tools.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import {
  WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA,
  WEB_SEARCH_EXA_OUTPUT_SCHEMA,
  WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA,
  WEB_SEARCH_OPENAI_OUTPUT_SCHEMA,
  WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA,
} from "#execution/model-port/provider-tool-schemas.js";
import type { JsonObject } from "#shared/json.js";
import type {
  WebSearchExaContentsOptions,
  WebSearchExaOptions,
  WebSearchSelection,
} from "#shared/web-search.js";
import { validateWebSearchExaOptions } from "#shared/web-search-exa.js";

type GatewayExaSearchConfig = NonNullable<Parameters<typeof aiGateway.tools.exaSearch>[0]>;
type GatewayExaContentsConfig = NonNullable<GatewayExaSearchConfig["contents"]>;

type WebSearchBackend =
  | "anthropic"
  | "exa"
  | "google"
  | "openai"
  | "parallel"
  | GatewaySchemaBackend;

type GatewaySchemaBackend = "browserbase" | "tako";

export function resolveWebSearchOutputSchema(
  backend: Exclude<WebSearchBackend, GatewaySchemaBackend>,
): JsonObject {
  switch (backend) {
    case "anthropic":
      return WEB_SEARCH_ANTHROPIC_OUTPUT_SCHEMA;
    case "exa":
      return WEB_SEARCH_EXA_OUTPUT_SCHEMA;
    case "google":
      return WEB_SEARCH_GOOGLE_OUTPUT_SCHEMA;
    case "openai":
      return WEB_SEARCH_OPENAI_OUTPUT_SCHEMA;
    case "parallel":
      return WEB_SEARCH_PARALLEL_OUTPUT_SCHEMA;
  }
}

export function resolveWebSearchBackend(
  profile: ModelProfile,
  selection: WebSearchSelection = { provider: "parallel" },
): WebSearchBackend | null {
  if (!profile.gateway) return resolveNativeWebSearchBackend(profile);
  if (selection.provider !== "native") return selection.provider;
  return resolveNativeWebSearchBackend(profile) ?? selection.fallback ?? null;
}

function resolveNativeWebSearchBackend(profile: ModelProfile): NativeWebSearchBackend | null {
  if (!NATIVE_WEB_SEARCH_BACKENDS.has(profile.provider)) return null;
  if (profile.provider === "google" && profile.googleSearchDropsTools) return null;
  return profile.provider as NativeWebSearchBackend;
}

type NativeWebSearchBackend = keyof typeof builtinProviderTools;

const NATIVE_WEB_SEARCH_BACKENDS: ReadonlySet<string> = new Set<NativeWebSearchBackend>([
  "anthropic",
  "google",
  "openai",
]);

export async function resolveWebSearchProviderTool(
  backend: WebSearchBackend,
  selection?: WebSearchSelection,
): Promise<ToolSet[string]> {
  switch (backend) {
    case "browserbase": {
      const { gateway } = await import("ai");
      return gateway.tools.browserbaseSearch();
    }
    case "tako": {
      const { gateway } = await import("ai");
      return gateway.tools.takoSearch();
    }
    case "exa": {
      const { gateway } = await import("ai");
      return attachWebSearchOutputSchema(
        gateway.tools.exaSearch(
          toGatewayExaSearchConfig(selection?.providerOptions?.exa),
        ) as ToolSet[string],
        backend,
      );
    }
    case "parallel": {
      const { gateway } = await import("ai");
      return attachWebSearchOutputSchema(
        gateway.tools.parallelSearch() as ToolSet[string],
        backend,
      );
    }
    case "openai":
    case "anthropic":
    case "google":
      return await builtinProviderTools[backend]();
  }
}

function toGatewayExaContentsConfig(
  contents: WebSearchExaContentsOptions,
): GatewayExaContentsConfig {
  return {
    ...(contents.text !== undefined && {
      text:
        typeof contents.text === "boolean"
          ? contents.text
          : {
              ...(contents.text.maxCharacters !== undefined && {
                maxCharacters: contents.text.maxCharacters,
              }),
              ...(contents.text.includeHtmlTags !== undefined && {
                includeHtmlTags: contents.text.includeHtmlTags,
              }),
              ...(contents.text.verbosity !== undefined && {
                verbosity: contents.text.verbosity,
              }),
              ...(contents.text.includeSections !== undefined && {
                includeSections: [...contents.text.includeSections],
              }),
              ...(contents.text.excludeSections !== undefined && {
                excludeSections: [...contents.text.excludeSections],
              }),
            },
    }),
    ...(contents.highlights !== undefined && {
      highlights:
        typeof contents.highlights === "boolean"
          ? contents.highlights
          : {
              ...(contents.highlights.query !== undefined && {
                query: contents.highlights.query,
              }),
              ...(contents.highlights.maxCharacters !== undefined && {
                maxCharacters: contents.highlights.maxCharacters,
              }),
            },
    }),
    ...(contents.maxAgeHours !== undefined && { maxAgeHours: contents.maxAgeHours }),
    ...(contents.livecrawlTimeout !== undefined && {
      livecrawlTimeout: contents.livecrawlTimeout,
    }),
    ...(contents.subpages !== undefined && { subpages: contents.subpages }),
    ...(contents.subpageTarget !== undefined && {
      subpageTarget:
        typeof contents.subpageTarget === "string"
          ? contents.subpageTarget
          : [...contents.subpageTarget],
    }),
    ...(contents.extras !== undefined && {
      extras: {
        ...(contents.extras.links !== undefined && { links: contents.extras.links }),
        ...(contents.extras.imageLinks !== undefined && {
          imageLinks: contents.extras.imageLinks,
        }),
      },
    }),
  };
}

function toGatewayExaSearchConfig(exa?: WebSearchExaOptions): GatewayExaSearchConfig {
  const validated =
    exa !== undefined
      ? validateWebSearchExaOptions(exa, "Invalid webSearch() Exa options:")
      : undefined;
  return {
    contents:
      validated?.contents !== undefined
        ? toGatewayExaContentsConfig(validated.contents)
        : { highlights: { maxCharacters: 1_000 } },
    numResults: validated?.numResults ?? 10,
    ...(validated?.type !== undefined && { type: validated.type }),
    ...(validated?.category !== undefined && { category: validated.category }),
    ...(validated?.userLocation !== undefined && { userLocation: validated.userLocation }),
    ...(validated?.includeDomains !== undefined && {
      includeDomains: [...validated.includeDomains],
    }),
    ...(validated?.excludeDomains !== undefined && {
      excludeDomains: [...validated.excludeDomains],
    }),
    ...(validated?.startPublishedDate !== undefined && {
      startPublishedDate: validated.startPublishedDate,
    }),
    ...(validated?.endPublishedDate !== undefined && {
      endPublishedDate: validated.endPublishedDate,
    }),
  };
}

function attachWebSearchOutputSchema(
  tool: ToolSet[string],
  backend: Exclude<WebSearchBackend, GatewaySchemaBackend>,
): ToolSet[string] {
  return {
    ...tool,
    outputSchema: jsonSchema(resolveWebSearchOutputSchema(backend) as JSONSchema7),
  } as ToolSet[string];
}
