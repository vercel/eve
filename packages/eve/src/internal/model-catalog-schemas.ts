import { z } from "zod";
import type { CatalogModel, CatalogModelProvider, ModelMetadata } from "#internal/model-catalog.js";

const MODEL_METADATA_KIND = "eve-model-metadata";
const MODEL_METADATA_VERSION = 1;

interface SchemaParser<T> {
  parse(value: unknown): T;
  safeParse(
    value: unknown,
  ):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: unknown };
}

const rawCatalogModelProviderSchema = z
  .object({
    provider: z.string().min(1),
    providerModelId: z.string().min(1),
    contextWindowTokens: z.number().int().nonnegative().optional(),
    maxOutputTokens: z.number().int().nonnegative().optional(),
  })
  .passthrough() satisfies z.ZodType<CatalogModelProvider>;

export const catalogModelProviderSchema: SchemaParser<CatalogModelProvider> =
  rawCatalogModelProviderSchema;

const rawCatalogModelSchema = z
  .object({
    slug: z.string().min(1),
    providers: z.array(rawCatalogModelProviderSchema).min(1),
  })
  .passthrough() satisfies z.ZodType<CatalogModel>;

export const catalogModelSchema: SchemaParser<CatalogModel> = rawCatalogModelSchema;

export const modelCatalogResponseSchema: SchemaParser<{
  readonly models: CatalogModel[];
  readonly providerAliases: Record<string, string>;
}> = z
  .object({
    models: z.array(rawCatalogModelSchema),
    providerAliases: z.record(z.string(), z.string()),
  })
  .passthrough();

export interface ModelCatalogCache {
  readonly fetchedAt: string;
  readonly kind: "eve-model-catalog-cache";
  readonly models: CatalogModel[];
  readonly providerAliases: Record<string, string>;
  readonly version: 2;
}

export const modelCatalogCacheSchema: SchemaParser<ModelCatalogCache> = z
  .object({
    fetchedAt: z.string(),
    kind: z.literal("eve-model-catalog-cache"),
    models: z.array(rawCatalogModelSchema),
    providerAliases: z.record(z.string(), z.string()),
    version: z.literal(2),
  })
  .strict();

export const modelMetadataSchema: SchemaParser<ModelMetadata> = z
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
  .strict() satisfies z.ZodType<ModelMetadata>;

export function parseModelMetadata(value: unknown): ModelMetadata {
  return modelMetadataSchema.parse(value);
}
