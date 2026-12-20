import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "#compiled/zod/index.js";
import { AI_GATEWAY_MODELS_CATALOG_URL, vercelGatewayFetch } from "#internal/gateway.js";
import {
  catalogModelSchema,
  createModelMetadata,
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
  modelCatalogResponseSchema,
  modelMetadataSchema,
  type ModelCatalog,
  type ModelCatalogEntry,
  type ModelMetadata,
} from "#internal/model-catalog.js";

export { modelMetadataSchema, type ModelMetadata };

const MODEL_CATALOG_CACHE_KIND = "eve-model-catalog-cache";
const MODEL_CATALOG_CACHE_VERSION = 2;
const MODEL_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const MODEL_CATALOG_FETCH_TIMEOUT_MS = 15_000;
const MODEL_CATALOG_RETRY_DELAYS_MS = [250, 500];
const MODEL_CATALOG_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const modelCatalogCacheSchema = z
  .object({
    fetchedAt: z.string(),
    kind: z.literal(MODEL_CATALOG_CACHE_KIND),
    models: z.array(catalogModelSchema),
    providerAliases: z.record(z.string(), z.string()),
    version: z.literal(MODEL_CATALOG_CACHE_VERSION),
  })
  .strict();

type ModelCatalogCache = z.infer<typeof modelCatalogCacheSchema>;

export interface CompiledRuntimeModelCatalogLoader {
  getModelLimits(modelId: string): Promise<ModelCatalogEntry | null>;
  getByProviderModelId(
    provider: string,
    providerModelId: string,
  ): Promise<ModelCatalogEntry | null>;
  loadModelMetadata(): Promise<ModelMetadata>;
}

export const resolveCompiledRuntimeModelCatalogCachePath = (appRoot: string): string =>
  join(appRoot, ".eve", "cache", "model-catalog.json");

export function createCompiledRuntimeModelCatalogLoader(
  appRoot: string,
): CompiledRuntimeModelCatalogLoader {
  let cachedPromise: Promise<ModelCatalogCache | null> | null = null;
  let fetchedError: unknown = null;
  let fetchedPromise: Promise<ModelCatalogCache> | null = null;

  const getCached = () => (cachedPromise ??= readModelCatalogCache(appRoot));
  const getFetched = async (): Promise<ModelCatalogCache> => {
    if (fetchedError !== null) throw fetchedError;
    if (fetchedPromise !== null) return await fetchedPromise;
    fetchedPromise = fetchAndPersistModelCatalog(appRoot).then((catalog) => {
      cachedPromise = Promise.resolve(catalog);
      return catalog;
    });
    try {
      return await fetchedPromise;
    } catch (error) {
      fetchedError = error;
      throw error;
    }
  };
  const resolveCatalog = async (forceRefresh = false): Promise<ModelCatalogCache> => {
    const cached = await getCached();
    if (!forceRefresh && cached !== null) {
      const fetchedAt = Date.parse(cached.fetchedAt);
      if (Number.isFinite(fetchedAt) && Date.now() - fetchedAt <= MODEL_CATALOG_CACHE_TTL_MS) {
        return cached;
      }
    }
    try {
      return await getFetched();
    } catch (error) {
      if (cached !== null) return cached;
      throw error;
    }
  };
  const lookup = async (find: (catalog: ModelCatalog) => ModelCatalogEntry | null) =>
    find(await resolveCatalog()) ?? find(await resolveCatalog(true));

  return {
    getByProviderModelId: (provider, id) =>
      lookup((c) => lookupCatalogModelByProviderModelId(c, provider, id)),
    getModelLimits: (modelId) => lookup((c) => lookupCatalogModelBySlug(c, modelId)),
    async loadModelMetadata() {
      try {
        const catalog = await resolveCatalog();
        return createModelMetadata({ catalog, fetchedAt: catalog.fetchedAt });
      } catch {
        return createModelMetadata(null);
      }
    },
  };
}

async function fetchModelCatalog(): Promise<unknown> {
  const signal = AbortSignal.timeout(MODEL_CATALOG_FETCH_TIMEOUT_MS);
  let retriedError: unknown;
  for (let attempt = 0; ; attempt++) {
    let retryableStatus = false;
    try {
      const response = await vercelGatewayFetch(AI_GATEWAY_MODELS_CATALOG_URL, { signal });
      if (response.ok) return await response.json();
      retryableStatus = MODEL_CATALOG_RETRY_STATUSES.has(response.status);
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `AI Gateway model catalog request failed with HTTP ${response.status} ${response.statusText}.`,
      );
    } catch (error) {
      if (signal.aborted) throw retriedError ?? error;
      const delayMs = MODEL_CATALOG_RETRY_DELAYS_MS[attempt];
      const transient =
        retryableStatus ||
        (error instanceof TypeError &&
          (error.message === "fetch failed" || error.message === "terminated"));
      if (delayMs === undefined || !transient) throw error;
      retriedError = error;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function fetchAndPersistModelCatalog(appRoot: string): Promise<ModelCatalogCache> {
  const parsed = modelCatalogResponseSchema.safeParse(await fetchModelCatalog());
  if (!parsed.success) {
    throw new Error("AI Gateway model catalog response did not match the expected schema.");
  }
  const cacheArtifact: ModelCatalogCache = {
    fetchedAt: new Date().toISOString(),
    kind: MODEL_CATALOG_CACHE_KIND,
    models: parsed.data.models,
    providerAliases: parsed.data.providerAliases,
    version: MODEL_CATALOG_CACHE_VERSION,
  };
  try {
    await mkdir(join(appRoot, ".eve", "cache"), { recursive: true });
    await writeFile(
      resolveCompiledRuntimeModelCatalogCachePath(appRoot),
      `${JSON.stringify(cacheArtifact, null, 2)}\n`,
      "utf8",
    );
  } catch {}
  return cacheArtifact;
}

async function readModelCatalogCache(appRoot: string): Promise<ModelCatalogCache | null> {
  try {
    const raw = await readFile(resolveCompiledRuntimeModelCatalogCachePath(appRoot), "utf8");
    const parsed = modelCatalogCacheSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
