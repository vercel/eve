import { z } from "#compiled/zod/index.js";

const THINKING_SUFFIX = "-thinking";
const MODEL_METADATA_KIND = "eve-model-metadata";
const MODEL_METADATA_VERSION = 1;

export const catalogModelProviderSchema = z
  .object({
    provider: z.string().min(1),
    providerModelId: z.string().min(1),
    contextWindowTokens: z.number().int().nonnegative().optional(),
    maxOutputTokens: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const catalogModelSchema = z
  .object({
    slug: z.string().min(1),
    providers: z.array(catalogModelProviderSchema).min(1),
  })
  .passthrough();

export const modelCatalogResponseSchema = z
  .object({
    models: z.array(catalogModelSchema),
    providerAliases: z.record(z.string(), z.string()),
  })
  .passthrough();

export type CatalogModelProvider = z.infer<typeof catalogModelProviderSchema>;
export type CatalogModel = z.infer<typeof catalogModelSchema>;

export interface ModelCatalog {
  readonly models: readonly CatalogModel[];
  readonly providerAliases: Readonly<Record<string, string>>;
}

export interface ModelCatalogEntry {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens?: number;
  readonly slug: string;
}

export const modelMetadataSchema = z
  .object({
    fetchedAt: z.string().nullable(),
    kind: z.literal(MODEL_METADATA_KIND),
    models: z.array(
      z
        .object({
          slug: z.string().min(1),
          providers: z
            .array(
              z
                .object({
                  contextWindowTokens: z.number().int().positive(),
                  maxOutputTokens: z.number().int().positive().optional(),
                  provider: z.string().min(1),
                  providerModelId: z.string().min(1),
                })
                .strict(),
            )
            .min(1),
        })
        .strict(),
    ),
    providerAliases: z.record(z.string(), z.string()),
    version: z.literal(MODEL_METADATA_VERSION),
  })
  .strict();

export type ModelMetadata = z.infer<typeof modelMetadataSchema>;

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

const BUILTIN_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  "amazon-bedrock": "bedrock",
  "google.vertex": "vertex",
  googleVertex: "vertex",
};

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

function resolveCatalogProviders(catalog: ModelCatalog, provider: string): readonly string[] {
  const segments = provider.split(".");
  const baseProvider = segments[0]!;
  const qualifiedProvider = segments.length >= 2 ? `${baseProvider}.${segments[1]!}` : undefined;
  const candidates: string[] = [];
  const add = (value: string | undefined): void => {
    if (value !== undefined && !candidates.includes(value)) {
      candidates.push(value);
    }
  };

  if (qualifiedProvider !== undefined) {
    add(
      readProviderAlias(catalog.providerAliases, qualifiedProvider) ??
        readProviderAlias(BUILTIN_PROVIDER_ALIASES, qualifiedProvider),
    );
  }
  const baseAlias = readProviderAlias(catalog.providerAliases, baseProvider);
  if (baseAlias !== undefined) {
    add(baseAlias);
  } else {
    add(readProviderAlias(BUILTIN_PROVIDER_ALIASES, baseProvider));
    add(baseProvider);
  }

  return candidates;
}

function readProviderAlias(
  aliases: Readonly<Record<string, string>>,
  provider: string,
): string | undefined {
  return Object.hasOwn(aliases, provider) ? aliases[provider] : undefined;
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
