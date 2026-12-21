import { z } from "zod";
import type { CatalogModel, CatalogModelProvider, ModelMetadata } from "#internal/model-catalog.js";

const MODEL_METADATA_KIND = "eve-model-metadata";
const MODEL_METADATA_VERSION = 1;

export const catalogModelProviderSchema = z
  .object({
    provider: z.string().min(1),
    providerModelId: z.string().min(1),
    contextWindowTokens: z.number().int().nonnegative().optional(),
    maxOutputTokens: z.number().int().nonnegative().optional(),
  })
  .passthrough() satisfies z.ZodType<CatalogModelProvider>;

export const catalogModelSchema = z
  .object({
    slug: z.string().min(1),
    providers: z.array(catalogModelProviderSchema).min(1),
  })
  .passthrough() satisfies z.ZodType<CatalogModel>;

export const modelCatalogResponseSchema = z
  .object({
    models: z.array(catalogModelSchema),
    providerAliases: z.record(z.string(), z.string()),
  })
  .passthrough();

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
  .strict() satisfies z.ZodType<ModelMetadata>;
