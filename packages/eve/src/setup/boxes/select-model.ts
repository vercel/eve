import { AI_GATEWAY_MODELS_URL, vercelGatewayFetch } from "#internal/gateway.js";
import { DEFAULT_AGENT_MODEL_ID } from "#shared/default-agent-model.js";
import {
  parseGatewayModelCatalog,
  type GatewayCatalogModel,
} from "#shared/gateway-model-catalog.js";

import type { SelectOption } from "../ask.js";

const FETCH_TIMEOUT_MS = 5000;
const WEB_SEARCH_TAG = "web-search";

export type { GatewayCatalogModel } from "#shared/gateway-model-catalog.js";

const FEATURED_MODEL_IDS: readonly string[] = [
  DEFAULT_AGENT_MODEL_ID,
  "anthropic/claude-opus-4.8",
  "openai/gpt-5.5",
];

function modelOption(
  value: string,
  label: string,
  hint: string,
  featured: boolean = true,
): SelectOption<string> {
  return { id: value, label, value, hint, featured: featured || undefined };
}

const FALLBACK_MODELS: SelectOption<string>[] = [
  modelOption(DEFAULT_AGENT_MODEL_ID, "GPT-6 Luna Fast", "OpenAI"),
  modelOption("anthropic/claude-opus-4.8", "Claude Opus 4.8", "Anthropic"),
  modelOption("openai/gpt-5.5", "GPT-5.5", "OpenAI"),
  modelOption("google/gemini-3.5", "Gemini 3.5", "Google", false),
];

const PROVIDER_BRANDS: Record<string, string> = {
  openai: "OpenAI",
  zai: "Z.AI",
  xai: "xAI",
  spacexai: "SpaceXAI",
  deepseek: "DeepSeek",
  moonshotai: "Moonshot AI",
};

function providerLabel(id: string): string {
  const provider = id.split("/")[0] ?? "";
  if (provider.length === 0) return "";
  return PROVIDER_BRANDS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

export async function fetchGatewayCatalog(signal?: AbortSignal): Promise<GatewayCatalogModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const requestSignal =
      signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const res = await vercelGatewayFetch(AI_GATEWAY_MODELS_URL, { signal: requestSignal });
    if (!res.ok) throw new Error(`AI Gateway model catalog request failed (${res.status}).`);
    return parseGatewayModelCatalog(await res.json());
  } finally {
    clearTimeout(timeout);
  }
}

function featuredPriority(id: string): number {
  const index = FEATURED_MODEL_IDS.indexOf(id);
  return index === -1 ? FEATURED_MODEL_IDS.length : index;
}

function compareCatalogModels(a: GatewayCatalogModel, b: GatewayCatalogModel): number {
  return (
    featuredPriority(a.id) - featuredPriority(b.id) ||
    (b.released ?? Number.NEGATIVE_INFINITY) - (a.released ?? Number.NEGATIVE_INFINITY) ||
    a.name.localeCompare(b.name) ||
    a.id.localeCompare(b.id)
  );
}

export function modelOptionsFromCatalog(
  catalog: readonly GatewayCatalogModel[] | undefined,
): SelectOption<string>[] {
  if (catalog === undefined) return FALLBACK_MODELS;
  const models = catalog
    .filter(
      (model) =>
        model.type === "language" &&
        (model.id === DEFAULT_AGENT_MODEL_ID || (model.tags ?? []).includes(WEB_SEARCH_TAG)),
    )
    .sort(compareCatalogModels);
  if (models.length === 0) return FALLBACK_MODELS;
  return models.map((model) =>
    modelOption(
      model.id,
      model.name,
      providerLabel(model.id),
      FEATURED_MODEL_IDS.includes(model.id),
    ),
  );
}
