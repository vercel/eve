const THINKING_SUFFIX = "-thinking";
const MODEL_METADATA_KIND = "eve-model-metadata";
const MODEL_METADATA_VERSION = 1;

export interface CatalogModelProvider {
  [key: string]: unknown;
  provider: string;
  providerModelId: string;
  contextWindowTokens?: number | undefined;
  maxOutputTokens?: number | undefined;
}

export interface CatalogModel {
  [key: string]: unknown;
  slug: string;
  providers: CatalogModelProvider[];
}

export interface ModelCatalog {
  readonly models: readonly CatalogModel[];
  readonly providerAliases: Readonly<Record<string, string>>;
}

export interface ModelCatalogEntry {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens?: number;
  readonly slug: string;
}

export interface ModelMetadata {
  fetchedAt: string | null;
  kind: typeof MODEL_METADATA_KIND;
  models: {
    slug: string;
    providers: {
      contextWindowTokens: number;
      maxOutputTokens?: number | undefined;
      provider: string;
      providerModelId: string;
    }[];
  }[];
  providerAliases: Record<string, string>;
  version: typeof MODEL_METADATA_VERSION;
}

export function createModelMetadata(
  input: { readonly catalog: ModelCatalog; readonly fetchedAt: string } | null,
): ModelMetadata {
  const models: ModelMetadata["models"] = [];
  for (const model of input?.catalog.models ?? []) {
    const providers = model.providers.flatMap((entry) => {
      const contextWindowTokens = contextWindowOf(entry);
      if (contextWindowTokens === null) return [];
      const projected: ModelMetadata["models"][number]["providers"][number] = {
        contextWindowTokens,
        provider: entry.provider,
        providerModelId: entry.providerModelId,
      };
      const maxOutputTokens = maxOutputOf(entry);
      if (maxOutputTokens !== undefined) projected.maxOutputTokens = maxOutputTokens;
      return [projected];
    });
    if (providers.length > 0) models.push({ slug: model.slug, providers });
  }
  return {
    fetchedAt: input?.fetchedAt ?? null,
    kind: MODEL_METADATA_KIND,
    models,
    providerAliases: { ...input?.catalog.providerAliases },
    version: MODEL_METADATA_VERSION,
  };
}

export function normalizeCatalogModelId(modelId: string): string {
  return modelId.endsWith(THINKING_SUFFIX) ? modelId.slice(0, -THINKING_SUFFIX.length) : modelId;
}

export function findCatalogModelBySlug(
  models: readonly CatalogModel[],
  slug: string,
): CatalogModel | undefined {
  const exact = models.find((model) => model.slug === slug);
  if (exact !== undefined) {
    return exact;
  }

  const normalized = normalizeCatalogModelId(slug);
  return normalized === slug ? undefined : models.find((model) => model.slug === normalized);
}

export function lookupCatalogModelBySlug(
  catalog: ModelCatalog,
  slug: string,
): ModelCatalogEntry | null {
  const model = findCatalogModelBySlug(catalog.models, slug);
  if (model === undefined) return null;
  for (const provider of model.providers) {
    const contextWindowTokens = contextWindowOf(provider);
    if (contextWindowTokens !== null) return entryOf(model.slug, contextWindowTokens, provider);
  }
  return null;
}

const BUILTIN_PROVIDER_ALIASES = new Map([
  ["amazon-bedrock", "bedrock"],
  ["google.vertex", "vertex"],
  ["googleVertex", "vertex"],
]);

export function lookupCatalogModelByProviderModelId(
  catalog: ModelCatalog,
  provider: string,
  providerModelId: string,
): ModelCatalogEntry | null {
  const normalizedModelId = normalizeCatalogModelId(providerModelId);

  for (const resolvedProvider of resolveCatalogProviders(catalog, provider)) {
    for (const model of catalog.models) {
      for (const entry of model.providers) {
        const contextWindowTokens = contextWindowOf(entry);
        if (
          contextWindowTokens !== null &&
          entry.provider === resolvedProvider &&
          normalizeCatalogModelId(entry.providerModelId) === normalizedModelId
        ) {
          return entryOf(model.slug, contextWindowTokens, entry);
        }
      }
    }
  }

  return null;
}

function resolveCatalogProviders(catalog: ModelCatalog, provider: string): Set<string> {
  const [base = "", sub] = provider.split(".");
  const alias = (key: string) =>
    Object.hasOwn(catalog.providerAliases, key) ? catalog.providerAliases[key] : undefined;
  const qualified = sub === undefined ? undefined : `${base}.${sub}`;
  const baseAlias = alias(base);
  const candidates = [
    qualified === undefined
      ? undefined
      : (alias(qualified) ?? BUILTIN_PROVIDER_ALIASES.get(qualified)),
    baseAlias ?? BUILTIN_PROVIDER_ALIASES.get(base),
    baseAlias === undefined ? base : undefined,
  ];
  return new Set(candidates.filter((value): value is string => value !== undefined));
}

function contextWindowOf(provider: CatalogModelProvider): number | null {
  return provider.contextWindowTokens === undefined || provider.contextWindowTokens <= 0
    ? null
    : provider.contextWindowTokens;
}

function maxOutputOf(provider: CatalogModelProvider): number | undefined {
  return provider.maxOutputTokens === undefined || provider.maxOutputTokens <= 0
    ? undefined
    : provider.maxOutputTokens;
}

function entryOf(
  slug: string,
  contextWindowTokens: number,
  provider: CatalogModelProvider,
): ModelCatalogEntry {
  const maxOutputTokens = maxOutputOf(provider);
  return maxOutputTokens === undefined
    ? { contextWindowTokens, slug }
    : { contextWindowTokens, maxOutputTokens, slug };
}
