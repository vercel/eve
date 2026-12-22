import { readPublishedGatewayModelIds, scanGatewayModelIds } from "./sandbox-image.js";

const AI_GATEWAY_MODELS_CATALOG_URL = "https://ai-gateway.vercel.sh/v1/models/catalog";
const DEFAULT_CONTEXT_WINDOW_TOKENS = 400_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;
const DEFAULT_GATEWAY_MODEL_IDS = [
  "anthropic/claude-opus-4.7",
  "anthropic/claude-sonnet-5",
  "zai/glm-5.2",
  "openai/gpt-5.6-luna-fast",
  "openai/gpt-6-luna-fast",
  "google/gemini-helium",
  "spacexai/grok-4.7",
  "openai/gpt-5.4",
  "openai/gpt-5.4-mini",
] as const;

const repoModelIds: ReadonlySet<string> = new Set([
  ...DEFAULT_GATEWAY_MODEL_IDS,
  ...(readPublishedGatewayModelIds() ?? scanGatewayModelIds()),
]);

const GATEWAY_FETCH = Symbol.for("eve.testing.gateway-fetch");
const FETCH_UNDER_GATEWAY = Symbol.for("eve.testing.fetch-under-gateway");
const fetchHolder = globalThis as {
  [GATEWAY_FETCH]?: typeof globalThis.fetch;
  [FETCH_UNDER_GATEWAY]?: typeof globalThis.fetch;
};

if (fetchHolder[GATEWAY_FETCH] !== globalThis.fetch) {
  fetchHolder[FETCH_UNDER_GATEWAY] = globalThis.fetch.bind(globalThis);
}

const fetchUnderGateway = fetchHolder[FETCH_UNDER_GATEWAY] as typeof globalThis.fetch;

const gatewayFetch = (async (input, init) => {
  const url = getRequestUrl(input);

  if (url === AI_GATEWAY_MODELS_CATALOG_URL) {
    return createGatewayModelCatalogResponse(repoModelIds);
  }

  return await fetchUnderGateway(input, init);
}) as typeof globalThis.fetch;

globalThis.fetch = gatewayFetch;
fetchHolder[GATEWAY_FETCH] = gatewayFetch;

function createGatewayModelCatalogResponse(modelIds: ReadonlySet<string>): Response {
  return new Response(
    JSON.stringify({
      models: [...modelIds].sort().map((id) => ({
        slug: id,
        providers: [
          {
            provider: id.split("/")[0],
            providerModelId: id.split("/").slice(1).join("/"),
            contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
            maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
          },
        ],
      })),
      providerAliases: {},
    }),
    {
      headers: {
        "content-type": "application/json",
      },
      status: 200,
    },
  );
}

function getRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (input instanceof Request) {
    return input.url;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  return String(input);
}
