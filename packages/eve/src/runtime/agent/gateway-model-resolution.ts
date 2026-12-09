import { AI_GATEWAY_MODELS_URL, vercelGatewayFetch } from "#internal/gateway.js";
import { readJsonBody } from "#internal/http/json-body.js";
import { createLogger } from "#internal/logging.js";
import { lookupCatalogModelBySlug, type ModelMetadata } from "#internal/model-catalog.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  EXPLICIT_REASONING_LEVELS,
  type AgentReasoningDefinition,
  type ExplicitReasoningLevel,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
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

const log = createLogger("runtime.gateway-model-resolution");

interface LoadedGatewayModelCatalog {
  readonly models: readonly GatewayCatalogModel[];
  readonly hasCapabilities: boolean;
}

interface GatewayCatalogCacheState {
  models?: readonly GatewayCatalogModel[];
  fetchedAt?: number;
  failedAt?: number;
  inFlight?: Promise<void>;
}

const catalogCache: GatewayCatalogCacheState = {};

export async function resolveOpenAgentModel(input: {
  readonly model: string;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly reasoning?: AgentReasoningDefinition;
  readonly toolName: string;
}): Promise<RuntimeModelReference> {
  const catalog = await loadGatewayModelCatalog(input.modelMetadata);
  const matched = matchGatewayModel(input, catalog);
  const contextWindowTokens =
    matched.contextWindow ?? (await lookupFallbackContextWindow(input.modelMetadata, matched.id));
  return {
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    id: matched.id,
    reasoning: input.reasoning ?? "provider-default",
  };
}

async function loadGatewayModelCatalog(
  modelMetadata: () => Promise<ModelMetadata>,
): Promise<LoadedGatewayModelCatalog> {
  const now = Date.now();
  const isFresh =
    catalogCache.models !== undefined &&
    catalogCache.fetchedAt !== undefined &&
    now - catalogCache.fetchedAt < FRESH_TTL_MS;
  const inCooldown =
    catalogCache.failedAt !== undefined && now - catalogCache.failedAt < FAILURE_COOLDOWN_MS;

  if (!isFresh && (catalogCache.inFlight !== undefined || !inCooldown)) {
    const refresh = (catalogCache.inFlight ??= fetchGatewayCatalogModels()
      .then(
        (models) => {
          catalogCache.models = models;
          catalogCache.fetchedAt = Date.now();
          catalogCache.failedAt = undefined;
        },
        (error: unknown) => {
          catalogCache.failedAt = Date.now();
          log.warn("AI Gateway model catalog fetch failed; using fallback", {
            error: toErrorMessage(error),
          });
        },
      )
      .finally(() => {
        if (catalogCache.inFlight === refresh) catalogCache.inFlight = undefined;
      }));
    await refresh;
  }

  return catalogCache.models !== undefined
    ? { hasCapabilities: true, models: catalogCache.models }
    : await fallbackCatalogFromMetadata(modelMetadata);
}

async function fetchGatewayCatalogModels(): Promise<readonly GatewayCatalogModel[]> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await vercelGatewayFetch(AI_GATEWAY_MODELS_URL, { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`AI Gateway model catalog request failed (${response.status}).`);
  }
  const body = await readJsonBody(response, MAX_CATALOG_BYTES);
  if (body.kind !== "json") {
    throw new Error(`AI Gateway model catalog response was ${body.kind}.`);
  }
  const models = parseGatewayModelCatalog(body.value);
  if (models.length === 0) {
    throw new Error("AI Gateway returned an empty model catalog.");
  }
  return models;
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

async function lookupFallbackContextWindow(
  modelMetadata: () => Promise<ModelMetadata>,
  modelId: string,
): Promise<number | undefined> {
  try {
    return lookupCatalogModelBySlug(await modelMetadata(), modelId)?.contextWindowTokens;
  } catch {
    return undefined;
  }
}

function matchGatewayModel(
  input: {
    readonly model: string;
    readonly reasoning?: AgentReasoningDefinition;
    readonly toolName: string;
  },
  catalog: LoadedGatewayModelCatalog,
): GatewayCatalogModel {
  const query = input.model.trim();
  const fail = (message: string, action: string): never => {
    throw new NonRetryableError(`${message} Retry ${input.toolName} without taskId ${action}`);
  };

  if (query.length === 0) {
    fail(
      "Model must be a non-empty string.",
      "using an exact AI Gateway model ID, or omit model to use your current model.",
    );
  }
  if (query.length > MAX_QUERY_LENGTH) {
    fail(
      `Model query is too long (maximum ${String(MAX_QUERY_LENGTH)} characters).`,
      "using an exact AI Gateway model ID, or omit model to use your current model.",
    );
  }
  if (catalog.models.length === 0) {
    fail(
      `Could not resolve model "${query}" because the AI Gateway model catalog is unavailable.`,
      "later, or omit model to use your current model.",
    );
  }

  const accept = (model: GatewayCatalogModel): GatewayCatalogModel => {
    if (
      catalog.hasCapabilities &&
      input.reasoning !== undefined &&
      input.reasoning !== "provider-default"
    ) {
      const supported = supportedReasoningLevels(model);
      if (!supported.includes(input.reasoning)) {
        if (supported.length > 0) {
          fail(
            `Model "${model.id}" does not support reasoning effort "${input.reasoning}". Supported reasoning levels: ${supported.join(", ")}.`,
            "using a supported reasoning level, or omit reasoning for the default.",
          );
        }
        fail(
          `Model "${model.id}" does not support configurable reasoning effort (got "${input.reasoning}").`,
          "without reasoning, or choose a model that supports reasoning.",
        );
      }
    }
    return model;
  };

  const failUnknown = (candidates: readonly GatewayCatalogModel[]): never => {
    if (candidates.length === 0) {
      fail(
        `Unknown AI Gateway model "${query}". No similar tool-capable language models were found.`,
        "using an exact model ID, or omit model to use your current model.",
      );
    }
    const lines = candidates
      .map((candidate) => formatCandidateLine(candidate, catalog.hasCapabilities))
      .join("\n");
    throw new NonRetryableError(
      `Unknown AI Gateway model "${query}". Closest matches:\n${lines}\nRetry ${input.toolName} without taskId using an exact model ID, or omit model to use your current model.`,
    );
  };

  const lowerQuery = query.toLowerCase();
  const exact = catalog.models.find((candidate) => candidate.id.toLowerCase() === lowerQuery);
  if (exact !== undefined) {
    if (!isEligibleToolModel(exact)) {
      fail(
        `Model "${exact.id}" is not a tool-capable language model and cannot run an agent session.`,
        "using a tool-capable AI Gateway model ID, or omit model to use your current model.",
      );
    }
    return accept(exact);
  }

  const eligible = catalog.models.filter(isEligibleToolModel);
  if (query.includes("/")) {
    return failUnknown(findClosestCandidates(query, eligible));
  }

  const normalizedQuery = normalizeModelText(query);
  if (normalizedQuery.length === 0) {
    return failUnknown([]);
  }

  const tier2 = eligible.filter(
    (candidate) =>
      normalizeModelText(slugOf(candidate.id)) === normalizedQuery ||
      normalizeModelText(candidate.name) === normalizedQuery ||
      normalizeModelText(candidate.id) === normalizedQuery,
  );
  const eligibleIds = new Set(eligible.map((candidate) => candidate.id.toLowerCase()));
  const matches =
    tier2.length > 0
      ? tier2
      : (() => {
          const exactTokenMatches = matchWholeTokenSubset(query, eligible, eligibleIds, false);
          return exactTokenMatches.length > 0
            ? exactTokenMatches
            : matchWholeTokenSubset(query, eligible, eligibleIds, true);
        })();

  if (matches.length === 1) return accept(matches[0]!);
  if (matches.length > 1) {
    const lines = [...matches]
      .sort(compareByRecencyThenId)
      .slice(0, MAX_AMBIGUOUS_CANDIDATES)
      .map((candidate) => formatCandidateLine(candidate, catalog.hasCapabilities))
      .join("\n");
    throw new NonRetryableError(
      `Model "${query}" matched multiple AI Gateway models:\n${lines}\nRetry ${input.toolName} without taskId using one of these exact model IDs, or omit model to use your current model.`,
    );
  }

  return failUnknown(findClosestCandidates(query, eligible));
}

function supportedReasoningLevels(model: GatewayCatalogModel): readonly ExplicitReasoningLevel[] {
  return EXPLICIT_REASONING_LEVELS.filter(
    (level) =>
      (level === "none" && model.toggleReasoning) || model.reasoningEfforts.includes(level),
  );
}

function isEligibleToolModel(model: GatewayCatalogModel): boolean {
  return model.type === "language" && model.tags?.includes("tool-use") === true;
}

function slugOf(id: string): string {
  const slash = id.indexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function normalizeModelText(value: string, splitDots = false): string {
  return value
    .toLowerCase()
    .replace(splitDots ? /[^a-z0-9]+/gu : /[^a-z0-9.]+/gu, " ")
    .trim();
}

function tokenize(value: string, splitDots = false): readonly string[] {
  const normalized = normalizeModelText(value, splitDots);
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
  splitDots: boolean,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const field of [model.name, model.id]) {
    for (const [token, count] of countTokens(tokenize(field, splitDots))) {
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
  splitDots: boolean,
): readonly GatewayCatalogModel[] {
  const queryTokens = tokenize(query, splitDots);
  if (queryTokens.length === 0) return [];
  const queryCounts = countTokens(queryTokens);
  const queryTokenSet = new Set(queryTokens);
  const versionPhrases = adjacentNumericPhrases(queryTokens);
  const matches = eligible.filter((candidate) => {
    const candidateCounts = candidateTokenCounts(candidate, splitDots);
    for (const [token, needed] of queryCounts) {
      if ((candidateCounts.get(token) ?? 0) < needed) return false;
    }
    if (versionPhrases.length > 0) {
      const idText = normalizeModelText(candidate.id, splitDots);
      const nameText = normalizeModelText(candidate.name, splitDots);
      for (const phrase of versionPhrases) {
        if (!containsWholePhrase(idText, phrase) && !containsWholePhrase(nameText, phrase)) {
          return false;
        }
      }
    }
    return true;
  });
  if (matches.length <= 1) return matches;
  const filtered = matches.filter(
    (candidate) => !isSuppressedVariantSibling(candidate, eligibleIds, queryTokenSet),
  );
  return filtered.length > 0 ? filtered : matches;
}

function adjacentNumericPhrases(tokens: readonly string[]): readonly string[] {
  const phrases: string[] = [];
  let run: string[] = [];
  for (const token of tokens) {
    if (/^\d+$/u.test(token)) {
      run.push(token);
      continue;
    }
    if (run.length >= 2) phrases.push(run.join(" "));
    run = [];
  }
  if (run.length >= 2) phrases.push(run.join(" "));
  return phrases;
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
  const queryTokens = [...new Set(tokenize(query, true))];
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
  const candidateTokens = [...new Set(tokenize(`${candidate.id} ${candidate.name}`, true))];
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
