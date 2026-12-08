import { AI_GATEWAY_MODELS_URL, vercelGatewayFetch } from "#internal/gateway.js";
import { lookupCatalogModelBySlug, type ModelMetadata } from "#internal/model-catalog.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import {
  parseGatewayModelCatalog,
  type GatewayCatalogModel,
} from "#shared/gateway-model-catalog.js";
import { NonRetryableError } from "#shared/run-errors.js";

const FETCH_TIMEOUT_MS = 5_000;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const FRESH_TTL_MS = 15 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 60 * 1000;
const MAX_QUERY_LENGTH = 160;
const MAX_AMBIGUOUS_CANDIDATES = 8;
const MAX_SUGGESTION_CANDIDATES = 6;
const MIN_SUGGESTION_SIMILARITY = 0.35;

const VARIANT_SUFFIXES = [
  "fast",
  "highspeed",
  "lightning",
  "ultraspeed",
  "ultrafast",
  "thinking",
] as const;

export const EXPLICIT_REASONING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export type SupportedReasoningEffort = (typeof EXPLICIT_REASONING_LEVELS)[number];

export interface LoadedGatewayModelCatalog {
  readonly models: readonly GatewayCatalogModel[];
  readonly hasCapabilities: boolean;
}

export interface ResolveGatewayModelInput {
  readonly model: string;
  readonly reasoning?: AgentReasoningDefinition;
  readonly hasCapabilities?: boolean;
}

export type GatewayModelQueryResult =
  | {
      readonly kind: "resolved";
      readonly model: GatewayCatalogModel;
      readonly supportedReasoning: readonly SupportedReasoningEffort[];
    }
  | {
      readonly kind: "invalid-query";
      readonly reason: string;
    }
  | {
      readonly kind: "invalid-reasoning";
      readonly requested: string;
    }
  | {
      readonly kind: "not-tool-capable";
      readonly model: GatewayCatalogModel;
    }
  | {
      readonly kind: "ambiguous";
      readonly query: string;
      readonly candidates: readonly GatewayCatalogModel[];
    }
  | {
      readonly kind: "unknown";
      readonly query: string;
      readonly candidates: readonly GatewayCatalogModel[];
    }
  | {
      readonly kind: "unsupported-reasoning";
      readonly model: GatewayCatalogModel;
      readonly requested: SupportedReasoningEffort;
      readonly supported: readonly SupportedReasoningEffort[];
    };

export interface ResolvedOpenAgentModel {
  readonly contextWindowTokens?: number;
  readonly id: string;
  readonly reasoning: AgentReasoningDefinition;
}

interface GatewayCatalogCacheState {
  models?: readonly GatewayCatalogModel[];
  fetchedAt?: number;
  failedAt?: number;
  inFlight?: Promise<readonly GatewayCatalogModel[] | undefined>;
}

const catalogCache: GatewayCatalogCacheState = {};

export async function loadGatewayModelCatalog(
  modelMetadata: () => Promise<ModelMetadata>,
): Promise<LoadedGatewayModelCatalog> {
  const now = Date.now();
  if (
    catalogCache.models !== undefined &&
    catalogCache.fetchedAt !== undefined &&
    now - catalogCache.fetchedAt < FRESH_TTL_MS
  ) {
    return { hasCapabilities: true, models: catalogCache.models };
  }

  if (catalogCache.inFlight !== undefined) {
    const fresh = await catalogCache.inFlight;
    if (fresh !== undefined) return { hasCapabilities: true, models: fresh };
    if (catalogCache.models !== undefined) {
      return { hasCapabilities: true, models: catalogCache.models };
    }
    return await fallbackCatalogFromMetadata(modelMetadata);
  }

  if (catalogCache.failedAt !== undefined && now - catalogCache.failedAt < FAILURE_COOLDOWN_MS) {
    if (catalogCache.models !== undefined) {
      return { hasCapabilities: true, models: catalogCache.models };
    }
    return await fallbackCatalogFromMetadata(modelMetadata);
  }

  const refresh = fetchGatewayCatalogModels()
    .then(
      (models) => {
        catalogCache.models = models;
        catalogCache.fetchedAt = Date.now();
        catalogCache.failedAt = undefined;
        return models;
      },
      () => {
        catalogCache.failedAt = Date.now();
        return undefined;
      },
    )
    .finally(() => {
      if (catalogCache.inFlight === refresh) catalogCache.inFlight = undefined;
    });
  catalogCache.inFlight = refresh;
  const fresh = await refresh;
  if (fresh !== undefined) return { hasCapabilities: true, models: fresh };
  if (catalogCache.models !== undefined) {
    return { hasCapabilities: true, models: catalogCache.models };
  }
  return await fallbackCatalogFromMetadata(modelMetadata);
}

async function fetchGatewayCatalogModels(): Promise<readonly GatewayCatalogModel[]> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await vercelGatewayFetch(AI_GATEWAY_MODELS_URL, { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`AI Gateway model catalog request failed (${response.status}).`);
  }
  const payload = await readBoundedJson(response, MAX_CATALOG_BYTES);
  const models = parseGatewayModelCatalog(payload);
  if (models.length === 0) {
    throw new Error("AI Gateway returned an empty model catalog.");
  }
  return models;
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`AI Gateway model catalog exceeded ${String(maxBytes)} bytes.`);
  }
  if (response.body === null) {
    throw new Error("AI Gateway model catalog response had an empty body.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`AI Gateway model catalog exceeded ${String(maxBytes)} bytes.`);
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function fallbackCatalogFromMetadata(
  modelMetadata: () => Promise<ModelMetadata>,
): Promise<LoadedGatewayModelCatalog> {
  try {
    const metadata = await modelMetadata();
    const models: GatewayCatalogModel[] = metadata.models.map((entry) => {
      const contextWindow = entry.providers.find(
        (provider) => provider.contextWindowTokens > 0,
      )?.contextWindowTokens;
      return {
        ...(contextWindow !== undefined && { contextWindow }),
        id: entry.slug,
        name: entry.slug,
        owned_by: entry.slug.split("/")[0] ?? "",
        reasoningEfforts: [],
        tags: ["tool-use"],
        toggleReasoning: false,
        type: "language",
      };
    });
    return { hasCapabilities: false, models };
  } catch {
    return { hasCapabilities: false, models: [] };
  }
}

export function supportedReasoningLevels(
  model: GatewayCatalogModel,
): readonly SupportedReasoningEffort[] {
  const supported = new Set<SupportedReasoningEffort>();
  for (const effort of model.reasoningEfforts) {
    if ((EXPLICIT_REASONING_LEVELS as readonly string[]).includes(effort)) {
      supported.add(effort as SupportedReasoningEffort);
    }
  }
  if (model.toggleReasoning) {
    supported.add("none");
  }
  return EXPLICIT_REASONING_LEVELS.filter((level) => supported.has(level));
}

export function resolveGatewayModelQuery(
  input: ResolveGatewayModelInput,
  catalog: readonly GatewayCatalogModel[],
): GatewayModelQueryResult {
  const query = input.model.trim();
  if (query.length === 0) {
    return { kind: "invalid-query", reason: "Model must be a non-empty string." };
  }
  if (query.length > MAX_QUERY_LENGTH) {
    return {
      kind: "invalid-query",
      reason: `Model query is too long (maximum ${String(MAX_QUERY_LENGTH)} characters).`,
    };
  }
  if (input.reasoning !== undefined && !isAgentReasoningDefinition(input.reasoning)) {
    return { kind: "invalid-reasoning", requested: String(input.reasoning) };
  }

  const hasCapabilities = input.hasCapabilities ?? true;
  const lowerQuery = query.toLowerCase();
  const exact = catalog.find((candidate) => candidate.id.toLowerCase() === lowerQuery);
  if (exact !== undefined) {
    if (!isEligibleToolModel(exact)) {
      return { kind: "not-tool-capable", model: exact };
    }
    return finalizeResolvedModel(exact, input.reasoning, hasCapabilities);
  }

  const eligible = catalog.filter(isEligibleToolModel);
  if (query.includes("/")) {
    return {
      candidates: findClosestCandidates(query, eligible),
      kind: "unknown",
      query,
    };
  }

  const normalizedQuery = normalizeModelText(query);
  if (normalizedQuery.length === 0) {
    return { candidates: [], kind: "unknown", query };
  }

  const tier2 = eligible.filter((candidate) => {
    const slug = slugOf(candidate.id);
    return (
      normalizeModelText(slug) === normalizedQuery ||
      normalizeModelText(candidate.name) === normalizedQuery ||
      normalizeModelText(candidate.id) === normalizedQuery
    );
  });
  if (tier2.length === 1) {
    return finalizeResolvedModel(tier2[0]!, input.reasoning, hasCapabilities);
  }
  if (tier2.length > 1) {
    return {
      candidates: sortByRecencyThenId(tier2).slice(0, MAX_AMBIGUOUS_CANDIDATES),
      kind: "ambiguous",
      query,
    };
  }

  const eligibleIds = new Set(eligible.map((candidate) => candidate.id.toLowerCase()));
  let tier3 = matchWholeTokenSubset(query, eligible, eligibleIds, normalizeModelText);
  if (tier3.length === 0) {
    tier3 = matchWholeTokenSubset(query, eligible, eligibleIds, normalizeModelTextSplitDots);
  }
  if (tier3.length === 1) {
    return finalizeResolvedModel(tier3[0]!, input.reasoning, hasCapabilities);
  }
  if (tier3.length > 1) {
    return {
      candidates: sortByRecencyThenId(tier3).slice(0, MAX_AMBIGUOUS_CANDIDATES),
      kind: "ambiguous",
      query,
    };
  }

  return {
    candidates: findClosestCandidates(query, eligible),
    kind: "unknown",
    query,
  };
}

export function formatGatewayModelResolutionError(
  result: Exclude<GatewayModelQueryResult, { readonly kind: "resolved" }>,
  toolName: string,
  hasCapabilities: boolean,
): string {
  switch (result.kind) {
    case "invalid-query":
      return `${result.reason} Retry ${toolName} without taskId using an exact AI Gateway model ID, or omit model to use your current model.`;
    case "invalid-reasoning":
      return `Invalid reasoning effort ${JSON.stringify(result.requested)}. Supported values are: ${EXPLICIT_REASONING_LEVELS.join(", ")}. Retry ${toolName} without taskId with a valid reasoning effort, or omit reasoning for the default.`;
    case "not-tool-capable":
      return `Model "${result.model.id}" is not a tool-capable language model and cannot run an agent session. Retry ${toolName} without taskId using a tool-capable AI Gateway model ID, or omit model to use your current model.`;
    case "ambiguous": {
      const lines = result.candidates
        .map((candidate) => formatCandidateLine(candidate, hasCapabilities))
        .join("\n");
      return `Model "${result.query}" matched multiple AI Gateway models:\n${lines}\nRetry ${toolName} without taskId using one of these exact model IDs, or omit model to use your current model.`;
    }
    case "unknown": {
      if (result.candidates.length === 0) {
        return `Unknown AI Gateway model "${result.query}". No similar tool-capable language models were found. Retry ${toolName} without taskId using an exact model ID, or omit model to use your current model.`;
      }
      const lines = result.candidates
        .map((candidate) => formatCandidateLine(candidate, hasCapabilities))
        .join("\n");
      return `Unknown AI Gateway model "${result.query}". Closest matches:\n${lines}\nRetry ${toolName} without taskId using an exact model ID, or omit model to use your current model.`;
    }
    case "unsupported-reasoning":
      return result.supported.length > 0
        ? `Model "${result.model.id}" does not support reasoning effort "${result.requested}". Supported reasoning levels: ${result.supported.join(", ")}. Retry ${toolName} without taskId using a supported reasoning level, or omit reasoning for the default.`
        : `Model "${result.model.id}" does not support configurable reasoning effort (got "${result.requested}"). Retry ${toolName} without taskId without reasoning, or choose a model that supports reasoning.`;
  }
}

export async function resolveOpenAgentModel(input: {
  readonly model: string;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly reasoning?: AgentReasoningDefinition;
  readonly toolName: string;
}): Promise<ResolvedOpenAgentModel> {
  const catalog = await loadGatewayModelCatalog(input.modelMetadata);
  const result = resolveGatewayModelQuery(
    {
      hasCapabilities: catalog.hasCapabilities,
      model: input.model,
      reasoning: input.reasoning,
    },
    catalog.models,
  );
  if (result.kind !== "resolved") {
    if (result.kind === "unknown" && catalog.models.length === 0) {
      throw new NonRetryableError(
        `Could not resolve model "${result.query}" because the AI Gateway model catalog is unavailable. Retry ${input.toolName} without taskId later, or omit model to use your current model.`,
      );
    }
    throw new NonRetryableError(
      formatGatewayModelResolutionError(result, input.toolName, catalog.hasCapabilities),
    );
  }
  const contextWindowTokens =
    result.model.contextWindow ??
    lookupCatalogModelBySlug(await input.modelMetadata(), result.model.id)?.contextWindowTokens;
  return {
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    id: result.model.id,
    reasoning: input.reasoning ?? "provider-default",
  };
}

function finalizeResolvedModel(
  model: GatewayCatalogModel,
  reasoning: AgentReasoningDefinition | undefined,
  hasCapabilities: boolean,
): GatewayModelQueryResult {
  const supported = hasCapabilities ? supportedReasoningLevels(model) : [];
  if (
    hasCapabilities &&
    reasoning !== undefined &&
    reasoning !== "provider-default" &&
    !supported.includes(reasoning)
  ) {
    return {
      kind: "unsupported-reasoning",
      model,
      requested: reasoning,
      supported,
    };
  }
  return { kind: "resolved", model, supportedReasoning: supported };
}

function isEligibleToolModel(model: GatewayCatalogModel): boolean {
  return model.type === "language" && model.tags?.includes("tool-use") === true;
}

function slugOf(id: string): string {
  const slash = id.indexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function normalizeModelText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/gu, " ")
    .trim();
}

function normalizeModelTextSplitDots(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function tokenize(value: string, normalize: (text: string) => string): readonly string[] {
  const normalized = normalize(value);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

function countTokens(tokens: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function candidateTokenCounts(
  model: GatewayCatalogModel,
  normalize: (text: string) => string,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const field of [slugOf(model.id), model.name, model.id]) {
    for (const [token, count] of countTokens(tokenize(field, normalize))) {
      const existing = counts.get(token) ?? 0;
      if (count > existing) counts.set(token, count);
    }
  }
  return counts;
}

function matchWholeTokenSubset(
  query: string,
  eligible: readonly GatewayCatalogModel[],
  eligibleIds: ReadonlySet<string>,
  normalize: (text: string) => string,
): readonly GatewayCatalogModel[] {
  const queryTokens = tokenize(query, normalize);
  if (queryTokens.length === 0) return [];
  const queryCounts = countTokens(queryTokens);
  const queryTokenSet = new Set(queryTokens);
  const matches = eligible.filter((candidate) => {
    const candidateCounts = candidateTokenCounts(candidate, normalize);
    for (const [token, needed] of queryCounts) {
      if ((candidateCounts.get(token) ?? 0) < needed) return false;
    }
    return true;
  });
  if (matches.length <= 1) return matches;
  const filtered = matches.filter(
    (candidate) => !isSuppressedVariantSibling(candidate, eligibleIds, queryTokenSet),
  );
  return filtered.length > 0 ? filtered : matches;
}

function isSuppressedVariantSibling(
  candidate: GatewayCatalogModel,
  eligibleIds: ReadonlySet<string>,
  queryTokens: ReadonlySet<string>,
): boolean {
  const lowerId = candidate.id.toLowerCase();
  for (const suffix of VARIANT_SUFFIXES) {
    const ending = `-${suffix}`;
    if (!lowerId.endsWith(ending)) continue;
    if (queryTokens.has(suffix)) return false;
    const baseId = lowerId.slice(0, -ending.length);
    if (eligibleIds.has(baseId)) return true;
  }
  return false;
}

function findClosestCandidates(
  query: string,
  eligible: readonly GatewayCatalogModel[],
): readonly GatewayCatalogModel[] {
  const queryNorm = normalizeModelText(query);
  const queryTokens = [...new Set(tokenize(query, normalizeModelTextSplitDots))];
  if (queryTokens.length === 0) return [];
  const totalWeight = queryTokens.reduce((sum, token) => sum + tokenWeight(token), 0);
  const scored: Array<{ readonly model: GatewayCatalogModel; readonly score: number }> = [];
  for (const candidate of eligible) {
    const score = scoreCandidateSimilarity(queryNorm, queryTokens, totalWeight, candidate);
    if (score >= MIN_SUGGESTION_SIMILARITY) {
      scored.push({ model: candidate, score });
    }
  }
  scored.sort((a, b) => {
    const diff = Math.round(b.score * 1000) - Math.round(a.score * 1000);
    if (diff !== 0) return diff;
    return compareByRecencyThenId(a.model, b.model);
  });
  return scored.slice(0, MAX_SUGGESTION_CANDIDATES).map((entry) => entry.model);
}

function tokenWeight(token: string): number {
  return /^\d+$/u.test(token) ? 0.5 : 1;
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  return ` ${haystack} `.includes(` ${needle} `);
}

function scoreCandidateSimilarity(
  queryNorm: string,
  queryTokens: readonly string[],
  totalWeight: number,
  candidate: GatewayCatalogModel,
): number {
  const slugNorm = normalizeModelText(slugOf(candidate.id));
  const nameNorm = normalizeModelText(candidate.name);
  const idNorm = normalizeModelText(candidate.id);
  const candidateTokens = [
    ...new Set(tokenize(`${candidate.id} ${candidate.name}`, normalizeModelTextSplitDots)),
  ];
  let matchedWeight = 0;
  let matchedCount = 0;
  for (const queryToken of queryTokens) {
    const weight = tokenWeight(queryToken);
    let best = 0;
    for (const candidateToken of candidateTokens) {
      if (candidateToken === queryToken) {
        best = 1;
        break;
      }
      const minLen = Math.min(queryToken.length, candidateToken.length);
      if (minLen < 3) continue;
      const maxLen = Math.max(queryToken.length, candidateToken.length);
      if (candidateToken.startsWith(queryToken) || queryToken.startsWith(candidateToken)) {
        best = Math.max(best, 0.65 * (minLen / maxLen));
      } else if (candidateToken.includes(queryToken) || queryToken.includes(candidateToken)) {
        best = Math.max(best, 0.45 * (minLen / maxLen));
      }
    }
    if (best > 0) {
      matchedWeight += best * weight;
      matchedCount += 1;
    }
  }
  let score = totalWeight > 0 ? matchedWeight / totalWeight : 0;
  if (queryNorm.length >= 3) {
    if (
      slugNorm.startsWith(queryNorm) ||
      nameNorm.startsWith(queryNorm) ||
      idNorm.startsWith(queryNorm)
    ) {
      score += 0.35;
    } else if (
      slugNorm.includes(queryNorm) ||
      nameNorm.includes(queryNorm) ||
      idNorm.includes(queryNorm)
    ) {
      score += 0.2;
    } else if (slugNorm.length >= 3 && containsWholePhrase(queryNorm, slugNorm)) {
      score += 0.25;
    }
  }
  if (score === 0) return 0;
  if (candidateTokens.length > 0) {
    score += 0.1 * (matchedCount / candidateTokens.length);
  }
  return score;
}

function sortByRecencyThenId(models: readonly GatewayCatalogModel[]): GatewayCatalogModel[] {
  return [...models].sort(compareByRecencyThenId);
}

function compareByRecencyThenId(a: GatewayCatalogModel, b: GatewayCatalogModel): number {
  const aReleased = a.released ?? Number.NEGATIVE_INFINITY;
  const bReleased = b.released ?? Number.NEGATIVE_INFINITY;
  if (aReleased !== bReleased) return bReleased - aReleased;
  return a.id.localeCompare(b.id);
}

function formatCandidateLine(model: GatewayCatalogModel, hasCapabilities: boolean): string {
  const label =
    model.name !== "" && model.name !== model.id ? `${model.id} (${model.name})` : model.id;
  const levels = hasCapabilities ? supportedReasoningLevels(model) : [];
  return levels.length > 0 ? `- ${label} — reasoning: ${levels.join(", ")}` : `- ${label}`;
}
