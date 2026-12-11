import { createHash } from "node:crypto";

import * as media from "./media.ts";
import {
  describeDefaultModel,
  describeImageModel,
  getConfiguredModelEntries,
  guidanceForModel,
  hasActiveModelFilter,
  isImageModelLike,
  isVideoModelLike,
  summarizeModelFilter,
} from "./model.ts";
import * as sh from "./shared.ts";
import type * as t from "./types.ts";

export { summarizeModelFilter };

export const DEFAULT_CATALOG_URL = "https://ai-gateway.vercel.sh/v1/models";
export const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
export const CATALOG_TTL_MS = 300_000;

const CATALOG_TIMEOUT_MS = 15_000;
const MAX_CACHE_ENTRIES = 32;
const COMPACT_PRICING_KEYS = [
  "video_duration_pricing",
  "image",
  "image_dimension_quality_pricing",
] as const;

interface CachedCatalog {
  readonly expiresAt: number;
  readonly models: readonly t.CatalogModelInfo[];
}

const catalogCache = new Map<string, CachedCatalog>();
const inFlightCatalogFetches = new Map<string, Promise<readonly t.CatalogModelInfo[]>>();

export function clearModelCatalogCache(): void {
  catalogCache.clear();
  inFlightCatalogFetches.clear();
}

export function resolveCatalogUrl(baseURL?: string): string {
  const trimmed = baseURL?.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_CATALOG_URL;
  if (/\/models$/i.test(trimmed)) return trimmed;
  if (/\/(?:v\d+\/)?ai$/i.test(trimmed)) return trimmed.replace(/\/ai$/i, "/models");
  return `${trimmed}/models`;
}

export function matchesModelFilter(
  model: t.CatalogModelInfo,
  filter: t.VideoModelFilterInput | undefined,
): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "function") return Boolean(filter(model));
  if (!matchesCompliance(model.zdr, filter.zdr)) return false;
  if (!matchesCompliance(model.noTraining, filter.noTraining)) return false;
  const tokens = modelProviderTokens(model);
  if (filter.providers !== undefined) {
    const allowed = normalizeProviderSet(filter.providers);
    if (!tokens.some((tok) => allowed.has(tok))) return false;
  }
  if (filter.excludeProviders && filter.excludeProviders.length > 0) {
    const excluded = normalizeProviderSet(filter.excludeProviders);
    if (tokens.some((tok) => excluded.has(tok))) return false;
  }
  if (filter.filter !== undefined && !filter.filter(model)) return false;
  return true;
}

export async function listCatalogModels(
  config: t.VideoExtensionConfig,
  input: t.ListModelsToolInput = {},
  options?: { readonly signal?: AbortSignal; readonly fetch?: typeof fetch },
): Promise<t.ListModelsToolOutput> {
  options?.signal?.throwIfAborted();
  const gatewayModels = await loadGatewayCatalog(config, options);
  const merged = mergeConfiguredModels(config, gatewayModels);
  const permitted = merged.filter((m) => matchesModelFilter(m, config.modelFilter));

  const permittedVideoIds = new Set(permitted.filter((m) => m.type === "video").map((m) => m.id));
  const filterActive = hasActiveModelFilter(config.modelFilter);
  const presets = getConfiguredModelEntries(config.models)
    .filter(
      (
        entry,
      ): entry is {
        readonly alias: string;
        readonly modelId: string;
        readonly input: string | t.VideoModelLike;
      } => Boolean(entry.alias) && (!filterActive || permittedVideoIds.has(entry.modelId)),
    )
    .map(({ alias, modelId }) => ({ alias, modelId }));

  const requestedType = input.type ?? "video";
  const imageDisabled = config.imageModel === false;
  const opFilter = input.operation?.trim().toLowerCase();
  const resFilter = input.resolution?.trim()
    ? normalizeResolutionToken(input.resolution)
    : undefined;
  const provFilter = input.provider?.trim().toLowerCase();
  const queryTokens = input.query?.trim()
    ? input.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    : undefined;

  const matched = permitted.filter((model) => {
    if (imageDisabled && model.type === "image") return false;
    if (requestedType !== "all" && model.type !== requestedType) return false;
    if (opFilter && !model.operations?.some((op) => op.toLowerCase() === opFilter)) return false;
    if (
      resFilter &&
      !model.resolutions?.some((res) => normalizeResolutionToken(res) === resFilter)
    ) {
      return false;
    }
    if (input.audio !== undefined && model.generateAudio !== input.audio) return false;
    if (provFilter && !modelProviderTokens(model).includes(provFilter)) return false;
    if (queryTokens && !matchesQueryTokens(model, queryTokens)) return false;
    return true;
  });

  const sorted = [...matched].sort(compareCatalogModels);
  const defaultVideoModel = describeDefaultModel(config);
  const defaultImageModel = describeImageModel(config);
  const filteredBy = summarizeModelFilter(config.modelFilter);

  return {
    defaultVideoModel,
    ...(defaultImageModel !== undefined && { defaultImageModel }),
    ...(presets.length > 0 && { presets }),
    ...(filteredBy !== undefined && { filteredBy }),
    models: sorted,
    total: sorted.length,
  };
}

export interface VideoModelCapabilities {
  readonly operations?: readonly t.VideoOperation[];
  readonly supportsVideoEdit: boolean;
  readonly supportsVideoExtend: boolean;
  readonly usesXaiVideoUrlOption: boolean;
  readonly omitAspectRatioOnExtend: boolean;
  readonly omitResolutionOnEdit: boolean;
}

const EDIT_VIDEO_OPERATIONS = new Set<string>([
  "video-editing",
  "motion-control",
  "video-to-video",
  "video-upscaling",
]);

function isGrok15Model(modelId: string): boolean {
  return /(?:^|\/)grok-imagine-video-1\.5(?:$|-)/i.test(modelId);
}

function isVeoModel(modelId: string): boolean {
  return /(?:^|\/)veo-/i.test(modelId);
}

function isGrokEditVideoModel(modelId: string, provider?: string): boolean {
  return (
    !isGrok15Model(modelId) &&
    (/^(?:(?:spacexai|xai)\/)?grok-imagine-video$/i.test(modelId) ||
      (/^(?:spacexai|xai)(?:\.|$)/i.test(provider ?? "") && !/1\.5/i.test(modelId)))
  );
}

function isSeedanceModel(modelId: string, provider?: string): boolean {
  return /^bytedance\/seedance/i.test(modelId) || /^bytedance(?:\.|$)/i.test(provider ?? "");
}

export function defaultVideoOperationsForModel(
  modelId: string,
  provider?: string,
): readonly t.VideoOperation[] | undefined {
  if (isGrok15Model(modelId)) {
    return ["text-to-video", "image-to-video"];
  }
  if (isGrokEditVideoModel(modelId, provider)) {
    return [
      "text-to-video",
      "image-to-video",
      "reference-to-video",
      "video-editing",
      "extend-video",
    ];
  }
  if (/(?:^|\/)veo-3\.1.*lite/i.test(modelId)) {
    return ["text-to-video"];
  }
  if (/(?:^|\/)veo-/i.test(modelId)) {
    return ["text-to-video", "image-to-video", "first-last-frame", "reference-to-video"];
  }
  if (/(?:^|\/)seedance-2\.5(?:$|-)/i.test(modelId)) {
    return [
      "text-to-video",
      "image-to-video",
      "first-last-frame",
      "reference-to-video",
      "video-editing",
      "extend-video",
    ];
  }
  return undefined;
}

export function deriveVideoModelCapabilities(
  modelId: string,
  provider?: string,
  catalogEntry?: t.CatalogModelInfo,
): VideoModelCapabilities {
  const operations = catalogEntry?.operations ?? defaultVideoOperationsForModel(modelId, provider);
  const normalizedOps = operations?.map((op) => op.toLowerCase());
  const allowsReferenceVideoFallback =
    normalizedOps !== undefined &&
    normalizedOps.includes("reference-to-video") &&
    !isVeoModel(modelId) &&
    !isGrok15Model(modelId);
  const supportsVideoEdit =
    normalizedOps === undefined
      ? true
      : allowsReferenceVideoFallback || normalizedOps.some((op) => EDIT_VIDEO_OPERATIONS.has(op));
  const supportsVideoExtend =
    normalizedOps === undefined
      ? true
      : allowsReferenceVideoFallback || normalizedOps.includes("extend-video");
  const usesXaiVideoUrlOption = isGrokEditVideoModel(modelId, provider);
  const omitAspectRatioOnExtend = isSeedanceModel(modelId, provider);
  return {
    ...(operations !== undefined && { operations }),
    supportsVideoEdit,
    supportsVideoExtend,
    usesXaiVideoUrlOption,
    omitAspectRatioOnExtend,
    omitResolutionOnEdit: usesXaiVideoUrlOption,
  };
}

function getCachedGatewayCatalog(
  config: t.VideoExtensionConfig,
): readonly t.CatalogModelInfo[] | undefined {
  const catalogUrl = resolveCatalogUrl(config.gateway?.baseURL);
  const headers = buildCatalogHeaders(config.gateway);
  const key = buildCacheKey(catalogUrl, headers);
  const cached = catalogCache.get(key);
  return cached && cached.expiresAt > Date.now() ? cached.models : undefined;
}

export async function resolveVideoModelCapabilities(
  config: t.VideoExtensionConfig,
  target: {
    readonly modelId: string;
    readonly provider?: string;
    readonly isCustomInstance?: boolean;
  },
  options?: {
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
    readonly fetchCatalog?: boolean;
  },
): Promise<VideoModelCapabilities> {
  let models = getCachedGatewayCatalog(config);
  if (!models && (options?.fetchCatalog || options?.fetch)) {
    models = await loadGatewayCatalog(config, options).catch((error) => {
      if (options?.signal?.aborted) throw error;
      return undefined;
    });
  }
  const catalogEntry = models?.find((m) => m.type === "video" && m.id === target.modelId);
  return deriveVideoModelCapabilities(target.modelId, target.provider, catalogEntry);
}

export async function assertModelAllowedByFilter(
  config: t.VideoExtensionConfig,
  target: {
    readonly kind: "video" | "image";
    readonly modelId: string;
    readonly isCustomInstance: boolean;
  },
  options?: { readonly signal?: AbortSignal; readonly fetch?: typeof fetch },
): Promise<void> {
  if (!hasActiveModelFilter(config.modelFilter)) return;
  options?.signal?.throwIfAborted();

  const gatewayModels = await loadGatewayCatalog(config, options);
  const merged = mergeConfiguredModels(config, gatewayModels);
  let entry = merged.find((m) => m.type === target.kind && m.id === target.modelId);

  if (!entry && target.isCustomInstance) {
    entry = buildSyntheticModel(target.kind, target.modelId);
  }

  if (!entry) {
    throw new Error(
      `Model "${target.modelId}" is not in the permitted model catalog for the configured modelFilter. Call the models tool to see permitted models.`,
    );
  }

  if (!matchesModelFilter(entry, config.modelFilter)) {
    const reason = describeExclusionReason(entry, config.modelFilter!);
    throw new Error(
      `Model "${target.modelId}" is excluded by modelFilter (${reason}). Call the models tool to see permitted models.`,
    );
  }
}

async function loadGatewayCatalog(
  config: t.VideoExtensionConfig,
  options?: { readonly signal?: AbortSignal; readonly fetch?: typeof fetch },
): Promise<readonly t.CatalogModelInfo[]> {
  options?.signal?.throwIfAborted();
  const catalogUrl = resolveCatalogUrl(config.gateway?.baseURL);
  if (!options?.fetch) {
    await media.assertSafePublicUrl(catalogUrl, { resolveDns: false });
  }
  const headers = buildCatalogHeaders(config.gateway);
  const key = buildCacheKey(catalogUrl, headers);

  const now = Date.now();
  const cached = catalogCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.models;
  }

  let promise = inFlightCatalogFetches.get(key);
  if (!promise) {
    const fetchFn = options?.fetch ?? globalThis.fetch;
    promise = fetchAndParseCatalog(catalogUrl, headers, fetchFn)
      .then((models) => {
        storeCatalogCache(key, models);
        return models;
      })
      .finally(() => {
        if (inFlightCatalogFetches.get(key) === promise) {
          inFlightCatalogFetches.delete(key);
        }
      });
    promise.catch(() => undefined);
    inFlightCatalogFetches.set(key, promise);
  }

  return raceWithSignal(promise, options?.signal);
}

async function fetchAndParseCatalog(
  catalogUrl: string,
  headers: Readonly<Record<string, string>>,
  fetchFn: typeof fetch,
): Promise<readonly t.CatalogModelInfo[]> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const res = await fetchFn(catalogUrl, {
    method: "GET",
    headers,
    redirect: "error",
    signal,
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw Object.assign(
      new Error(`Failed to fetch model catalog from ${catalogUrl}: HTTP ${res.status}.`),
      { statusCode: res.status },
    );
  }

  const contentLength = Number(res.headers.get("content-length")?.trim() || Number.NaN);
  if (Number.isFinite(contentLength) && contentLength > MAX_CATALOG_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `Model catalog response exceeds maximum allowed size of ${MAX_CATALOG_BYTES} bytes (Content-Length: ${contentLength}).`,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = res.body
      ? await media.readBoundedStream(res.body, MAX_CATALOG_BYTES, { signal })
      : new Uint8Array(await res.arrayBuffer());
  } catch (error) {
    if (error instanceof media.StreamLimitExceededError) {
      throw new Error(
        `Model catalog response exceeds maximum allowed size of ${MAX_CATALOG_BYTES} bytes.`,
      );
    }
    throw error;
  }
  if (bytes.byteLength > MAX_CATALOG_BYTES) {
    throw new Error(
      `Model catalog response exceeds maximum allowed size of ${MAX_CATALOG_BYTES} bytes.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new Error("Model catalog returned invalid JSON.", { cause: error });
  }
  const root = sh.asRecord(parsed);
  if (!root || !Array.isArray(root.data)) {
    throw new Error('Model catalog JSON is missing a "data" array.');
  }

  const models: t.CatalogModelInfo[] = [];
  for (const item of root.data) {
    const parsedEntry = parseGatewayModelEntry(item);
    if (parsedEntry) models.push(parsedEntry);
  }
  return models;
}

function parseGatewayModelEntry(raw: unknown): t.CatalogModelInfo | undefined {
  const rec = sh.asRecord(raw);
  if (!rec) return undefined;
  const type = rec.type;
  if (type !== "video" && type !== "image") return undefined;
  const id = sh.readStr(rec.id);
  if (!id) return undefined;

  const name = sh.readStr(rec.name) ?? id;
  const description = sh.readStr(rec.description);
  const provider = sh.readStr(rec.owned_by) ?? providerFromModelId(id);
  const zdr = parseComplianceLevel(rec.zdr);
  const noTraining = parseComplianceLevel(rec.no_training ?? rec.noTraining);
  const caps = sh.asRecord(rec.video_capabilities);
  const operations = readStringArray(caps?.supported_operations);
  const resolutions = readStringArray(caps?.supported_resolutions);
  const aspectRatios = readStringArray(caps?.supported_aspect_ratios);
  const durationsSeconds = readPositiveNumberArray(caps?.supported_durations_seconds);
  const generateAudio = typeof caps?.generate_audio === "boolean" ? caps.generate_audio : undefined;
  const fps = readPositiveNumberArray(caps?.supported_fps);
  const pricing = compactPricing(rec.pricing);
  const guidance = type === "video" ? guidanceForModel(id) : undefined;

  return {
    id,
    name,
    ...(description !== undefined && { description }),
    type,
    provider,
    ...(zdr !== undefined && { zdr }),
    ...(noTraining !== undefined && { noTraining }),
    ...(operations !== undefined && { operations }),
    ...(resolutions !== undefined && { resolutions }),
    ...(aspectRatios !== undefined && { aspectRatios }),
    ...(durationsSeconds !== undefined && { durationsSeconds }),
    ...(generateAudio !== undefined && { generateAudio }),
    ...(fps !== undefined && { fps }),
    ...(pricing !== undefined && { pricing }),
    ...(guidance !== undefined && { guidance }),
  };
}

function mergeConfiguredModels(
  config: t.VideoExtensionConfig,
  gatewayModels: readonly t.CatalogModelInfo[],
): t.CatalogModelInfo[] {
  const byKey = new Map<string, t.CatalogModelInfo>();
  for (const model of gatewayModels) {
    byKey.set(`${model.type}:${model.id}`, model);
  }

  const addCustomVideo = (instance: t.VideoModelLike) => {
    const key = `video:${instance.modelId}`;
    if (!byKey.has(key)) {
      byKey.set(key, buildSyntheticModel("video", instance.modelId, instance.provider));
    }
  };

  if (
    config.model !== undefined &&
    typeof config.model !== "string" &&
    isVideoModelLike(config.model)
  ) {
    addCustomVideo(config.model);
  }

  const aliasesByVideoId = new Map<string, string[]>();
  for (const entry of getConfiguredModelEntries(config.models)) {
    if (typeof entry.input !== "string" && isVideoModelLike(entry.input)) {
      addCustomVideo(entry.input);
    }
    if (entry.alias) {
      const list = aliasesByVideoId.get(entry.modelId) ?? [];
      if (!list.includes(entry.alias)) list.push(entry.alias);
      aliasesByVideoId.set(entry.modelId, list);
    }
  }

  if (
    config.imageModel !== undefined &&
    config.imageModel !== false &&
    typeof config.imageModel !== "string" &&
    isImageModelLike(config.imageModel)
  ) {
    const key = `image:${config.imageModel.modelId}`;
    if (!byKey.has(key)) {
      byKey.set(
        key,
        buildSyntheticModel("image", config.imageModel.modelId, config.imageModel.provider),
      );
    }
  }

  const defaultVideoModel = describeDefaultModel(config);
  const defaultImageModel = describeImageModel(config);

  const merged: t.CatalogModelInfo[] = [];
  for (const model of byKey.values()) {
    const aliases = model.type === "video" ? aliasesByVideoId.get(model.id) : undefined;
    const isDefault =
      (model.type === "video" && model.id === defaultVideoModel) ||
      (model.type === "image" && defaultImageModel !== undefined && model.id === defaultImageModel);
    if (aliases?.length || isDefault) {
      merged.push({
        ...model,
        ...(aliases?.length && { aliases }),
        ...(isDefault && { isDefault: true }),
      });
    } else {
      merged.push(model);
    }
  }
  return merged;
}

function buildSyntheticModel(
  kind: "video" | "image",
  modelId: string,
  instanceProvider?: string,
): t.CatalogModelInfo {
  const provider = providerFromModelId(modelId, instanceProvider);
  const operations =
    kind === "video" ? defaultVideoOperationsForModel(modelId, instanceProvider) : undefined;
  const guidance = kind === "video" ? guidanceForModel(modelId) : undefined;
  return {
    id: modelId,
    name: modelId,
    type: kind,
    provider,
    ...(operations !== undefined && { operations }),
    ...(guidance !== undefined && { guidance }),
  };
}

function providerFromModelId(modelId: string, fallbackProvider?: string): string {
  const slash = modelId.indexOf("/");
  if (slash > 0) {
    const prefix = modelId.slice(0, slash).trim();
    if (prefix) return prefix;
  }
  const fallback = fallbackProvider?.trim();
  if (fallback) {
    const base = fallback.split(".", 1)[0].trim();
    if (base) return base;
  }
  return "custom";
}

function buildCatalogHeaders(
  gatewayOpts: t.VideoExtensionConfig["gateway"],
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (gatewayOpts?.headers) {
    for (const [k, v] of Object.entries(gatewayOpts.headers)) {
      headers[k] = v;
    }
  }
  const apiKey = gatewayOpts?.apiKey?.trim();
  if (apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function buildCacheKey(catalogUrl: string, headers: Readonly<Record<string, string>>): string {
  const normalized = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify([catalogUrl, normalized]))
    .digest("hex");
}

function storeCatalogCache(key: string, models: readonly t.CatalogModelInfo[]): void {
  const now = Date.now();
  if (catalogCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of catalogCache) {
      if (v.expiresAt <= now) catalogCache.delete(k);
    }
    if (catalogCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = catalogCache.keys().next().value;
      if (oldestKey !== undefined) catalogCache.delete(oldestKey);
    }
  }
  catalogCache.set(key, { expiresAt: now + CATALOG_TTL_MS, models });
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException("Aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("Aborted.", "AbortError"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function parseComplianceLevel(value: unknown): t.ModelComplianceLevel | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  return lower === "all" || lower === "some" || lower === "none" ? lower : undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function readPositiveNumberArray(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter(
    (item): item is number => typeof item === "number" && Number.isFinite(item) && item > 0,
  );
  return items.length > 0 ? items : undefined;
}

function hasNonEmptyPricingValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length > 0;
  const rec = sh.asRecord(value);
  return rec !== undefined && Object.keys(rec).length > 0;
}

function compactPricing(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  const rec = sh.asRecord(raw);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of COMPACT_PRICING_KEYS) {
    const value = rec[key];
    if (hasNonEmptyPricingValue(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function matchesCompliance(
  actual: t.ModelComplianceLevel | undefined,
  requirement: boolean | "all" | "some" | undefined,
): boolean {
  if (requirement === undefined || requirement === false) return true;
  if (requirement === true || requirement === "all") return actual === "all";
  return actual === "all" || actual === "some";
}

function normalizeProviderSet(providers: readonly string[]): Set<string> {
  return new Set(providers.map((p) => p.trim().toLowerCase()).filter(Boolean));
}

function modelProviderTokens(model: t.CatalogModelInfo): readonly string[] {
  const tokens: string[] = [];
  const prov = model.provider.trim().toLowerCase();
  if (prov) tokens.push(prov);
  const slash = model.id.indexOf("/");
  if (slash > 0) {
    const prefix = model.id.slice(0, slash).trim().toLowerCase();
    if (prefix && prefix !== prov) tokens.push(prefix);
  }
  return tokens;
}

function normalizeResolutionToken(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower === "2160p" ? "4k" : lower;
}

function matchesQueryTokens(model: t.CatalogModelInfo, tokens: readonly string[]): boolean {
  const haystack = [
    model.id,
    model.name,
    model.description ?? "",
    model.provider,
    ...(model.aliases ?? []),
    ...(model.operations ?? []),
    model.guidance ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

function catalogSortRank(model: t.CatalogModelInfo): number {
  if (model.isDefault && model.type === "video") return 0;
  if (model.aliases && model.aliases.length > 0) return 1;
  if (model.isDefault && model.type === "image") return 2;
  return 3;
}

function compareCatalogModels(a: t.CatalogModelInfo, b: t.CatalogModelInfo): number {
  const rankDiff = catalogSortRank(a) - catalogSortRank(b);
  if (rankDiff !== 0) return rankDiff;
  const idDiff = a.id.localeCompare(b.id);
  if (idDiff !== 0) return idDiff;
  return a.type === b.type ? 0 : a.type === "video" ? -1 : 1;
}

function describeExclusionReason(
  model: t.CatalogModelInfo,
  filter: t.VideoModelFilterInput,
): string {
  if (typeof filter === "function") return "custom filter predicate";
  const reasons: string[] = [];
  if (!matchesCompliance(model.zdr, filter.zdr)) {
    reasons.push(`zdr: "${model.zdr ?? "unknown"}"`);
  }
  if (!matchesCompliance(model.noTraining, filter.noTraining)) {
    reasons.push(`noTraining: "${model.noTraining ?? "unknown"}"`);
  }
  const tokens = modelProviderTokens(model);
  if (filter.providers !== undefined) {
    const allowed = normalizeProviderSet(filter.providers);
    if (!tokens.some((tok) => allowed.has(tok))) {
      reasons.push(`provider: "${model.provider}" not in allowed providers`);
    }
  }
  if (filter.excludeProviders && filter.excludeProviders.length > 0) {
    const excluded = normalizeProviderSet(filter.excludeProviders);
    if (tokens.some((tok) => excluded.has(tok))) {
      reasons.push(`provider: "${model.provider}" is excluded`);
    }
  }
  if (reasons.length === 0 && filter.filter !== undefined && !filter.filter(model)) {
    reasons.push("custom filter predicate");
  }
  return reasons.join(", ") || "policy restriction";
}
