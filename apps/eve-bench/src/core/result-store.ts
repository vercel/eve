import { isEveFamily, isHarnessName } from "./harness-names.ts";
import { isMeasured } from "./measurement.ts";
import { formatModelVersion, modelVersionKey, type ModelVersion } from "./model-version.ts";
import { canPoolResults, DEFAULT_POOL_WINDOW } from "./result-pool.ts";
import type { JobResult } from "./result.ts";

export const RESULT_STORE_SCHEMA_VERSION = "1";
export const MAX_STORE_OBJECT_BYTES = 32 * 1024 * 1024;
export const MAX_REFERENCE_HARNESSES = 7;
/** Publishing events whose results may be selected automatically as baselines or references. */
export const ELIGIBLE_PUBLISH_EVENTS: ReadonlySet<string> = new Set([
  "workflow_dispatch",
  "push",
  "schedule",
]);
const MAX_LISTED_BLOBS = 10_000;

export interface StoreEntry {
  readonly schemaVersion: typeof RESULT_STORE_SCHEMA_VERSION;
  readonly repository: string;
  readonly harness: string;
  readonly model: string;
  readonly dataset: { readonly name: string; readonly version: string; readonly commit: string };
  readonly source: { readonly revision: string; readonly path: string };
  readonly run: {
    readonly id: string;
    readonly attempt: number;
    readonly url: string;
    readonly event: string;
    readonly ref: string;
  };
  readonly runnerRevision: string;
  readonly task: string | null;
  readonly attempts: number;
  readonly publishedAt: string;
  readonly resultUrl: string;
}

export interface StoredEntry extends StoreEntry {
  /** Store pathname of the sibling `result.json`, as listed by the store. */
  readonly resultPathname: string;
  /** URL of the listed result blob; overrides whatever entry.json claimed. Reads always use listed URLs. */
  readonly resultUrl: string;
  readonly entryUrl: string;
}

export interface StoreScope {
  readonly repository: string;
  readonly dataset: { readonly name: string; readonly version: string };
  readonly model: string;
}

export interface StoreBlob {
  readonly pathname: string;
  readonly url: string;
  readonly size: number;
}

/** Minimal object-store surface; the Vercel Blob implementation lives in execution/. */
export interface BlobClient {
  list(prefix: string): AsyncIterable<StoreBlob>;
  /** Read a listed blob URL fully, rejecting bodies larger than `maxBytes`. Returns undefined when missing. */
  get(url: string, maxBytes: number): Promise<Uint8Array | undefined>;
  put(pathname: string, body: string, contentType: string): Promise<{ url: string }>;
}

export interface ResolveInput extends StoreScope {
  readonly harness: string;
  readonly candidateRevision: string;
  /** When set, only results measured at this catalog release are selected. */
  readonly modelVersion?: ModelVersion;
  /** Maximum number of recent compatible runs to include in `baselinePool` (default 5). */
  readonly poolWindow?: number;
  /**
   * The candidate's compaction setup. A baseline of `harness` is selected only from results that
   * measured the same strategy, window and threshold; unset selects results that set none. Only
   * `eve`-family harnesses have compaction.
   */
  readonly compaction?: CompactionSelector;
}

export interface CompactionSelector {
  readonly strategy: string;
  readonly contextWindowTokens?: number;
  readonly threshold?: number;
}

/** The compaction a result measured, as recorded in its declared harness settings. */
function measuredCompaction(result: JobResult): [unknown, unknown, unknown] {
  const settings = result.provenance?.harnessSettings;
  return [
    settings?.compaction ?? null,
    settings?.contextWindowTokens ?? null,
    settings?.compactionThreshold ?? null,
  ];
}

export interface Resolution {
  readonly baseline: StoredEntry | null;
  /** Newest compatible stored baseline runs (newest first, starting with `baseline`), up to `poolWindow`. */
  readonly baselinePool?: readonly StoredEntry[];
  readonly references: readonly StoredEntry[];
  /** Human-readable notes about entries that were skipped; never include store internals. */
  readonly issues: readonly string[];
}

export interface ResultStore {
  publish(
    result: JobResult,
    entry: StoreEntry,
  ): Promise<{ url: string; entryUrl: string; pathname: string }>;
  listEntries(scope: StoreScope): Promise<StoredEntry[]>;
  resolve(input: ResolveInput): Promise<Resolution>;
  /** Load and validate the result blob at a listed URL. */
  loadResult(url: string): Promise<JobResult>;
  /** Locate a `result.json` by exact store pathname (via listing) and load it; never requests a raw pathname. */
  findResult(pathname: string): Promise<JobResult>;
}

export class ResultStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ResultStoreError";
  }
}

const safeSegment = /^[A-Za-z0-9_.-]+$/u;

/**
 * Deterministic, injective encoding of one path segment. Every character outside
 * `[A-Za-z0-9_.-]` — including `~`, `/`, and `@` — becomes `~` plus two hex digits
 * per UTF-8 byte, so encoded segments never collide, never contain the layout
 * separators, and contain no `%` (the Blob SDK re-encodes percent escapes in pathnames).
 */
export function encodeSegment(value: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new ResultStoreError("path segment must be a non-empty string");
  const encoded = Array.from(value, (character) =>
    safeSegment.test(character) ? character : escapeBytes(character),
  ).join("");
  return /^\.+$/u.test(encoded) ? encoded.replaceAll(".", "~2E") : encoded;
}

function escapeBytes(character: string): string {
  return Array.from(
    new TextEncoder().encode(character),
    (byte) => `~${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
}

export function scopePrefix(scope: StoreScope): string {
  const repository = scope.repository.split("/");
  if (repository.length !== 2 || repository.some((part) => !part))
    throw new ResultStoreError("repository must be owner/repository");
  return `results/${repository.map(encodeSegment).join("/")}/${encodeSegment(scope.dataset.name)}@${encodeSegment(scope.dataset.version)}/${encodeSegment(scope.model)}/`;
}

export function entryDirectory(entry: StoreEntry): string {
  const publishedAt = new Date(entry.publishedAt);
  if (Number.isNaN(publishedAt.getTime()))
    throw new ResultStoreError("publishedAt must be an ISO timestamp");
  return `${scopePrefix(entry)}${encodeSegment(entry.harness)}/${encodeSegment(`${publishedAt.toISOString()}-${entry.run.id}-${entry.run.attempt}`)}/`;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isPositiveInteger = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0;

export function isStoreEntry(value: unknown): value is StoreEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const dataset = entry.dataset as Record<string, unknown> | undefined;
  const source = entry.source as Record<string, unknown> | undefined;
  const run = entry.run as Record<string, unknown> | undefined;
  return (
    entry.schemaVersion === RESULT_STORE_SCHEMA_VERSION &&
    isText(entry.repository) &&
    isText(entry.harness) &&
    isText(entry.model) &&
    !!dataset &&
    isText(dataset.name) &&
    isText(dataset.version) &&
    isText(dataset.commit) &&
    !!source &&
    isText(source.revision) &&
    isText(source.path) &&
    !!run &&
    isText(run.id) &&
    isPositiveInteger(run.attempt) &&
    isText(run.url) &&
    isText(run.event) &&
    typeof run.ref === "string" &&
    isText(entry.runnerRevision) &&
    (entry.task === null || isText(entry.task)) &&
    isPositiveInteger(entry.attempts) &&
    isText(entry.publishedAt) &&
    !Number.isNaN(new Date(entry.publishedAt).getTime()) &&
    isText(entry.resultUrl)
  );
}

/** Metadata eligibility for automatic selection: full dataset, trusted event, same repository and scope. */
export function isEligibleEntry(entry: StoreEntry, scope: StoreScope): boolean {
  return (
    entry.task === null &&
    ELIGIBLE_PUBLISH_EVENTS.has(entry.run.event) &&
    entry.repository === scope.repository &&
    entry.dataset.name === scope.dataset.name &&
    entry.dataset.version === scope.dataset.version &&
    entry.model === scope.model
  );
}

/** A complete measured result: every expected task/attempt present once with a finite reward and a measured agent outcome. */
export function isCompleteMeasuredResult(result: JobResult): boolean {
  const provenance = result.provenance;
  if (!provenance || !isPositiveInteger(provenance.execution?.attempts)) return false;
  const tasks = Object.keys(provenance.verifiers ?? {});
  if (tasks.length === 0) return false;
  const seen = new Set<string>();
  for (const trial of result.trials) {
    if (!isMeasured(trial)) return false;
    if (trial.harness !== result.harness || trial.model !== result.model) return false;
    if (!tasks.includes(trial.task)) return false;
    const key = `${trial.task}\0${trial.attempt}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  for (const task of tasks) {
    for (let attempt = 1; attempt <= provenance.execution.attempts; attempt++)
      if (!seen.has(`${task}\0${attempt}`)) return false;
  }
  return true;
}

export function newestFirst<T extends StoreEntry>(entries: readonly T[]): T[] {
  return [...entries].sort(
    (a, b) =>
      Date.parse(b.publishedAt) - Date.parse(a.publishedAt) ||
      (a.run.id < b.run.id ? 1 : a.run.id > b.run.id ? -1 : 0),
  );
}

export interface ResultStoreOptions {
  /** Validates a parsed JSON value as a JobResult; the capable layer supplies the zod schema. */
  readonly parseResult: (value: unknown) => JobResult | undefined;
}

export function createResultStore(client: BlobClient, options: ResultStoreOptions): ResultStore {
  const readJson = async (url: string): Promise<unknown> => {
    const bytes = await client.get(url, MAX_STORE_OBJECT_BYTES);
    if (!bytes) throw new ResultStoreError("stored object is missing");
    if (bytes.byteLength > MAX_STORE_OBJECT_BYTES)
      throw new ResultStoreError("stored object exceeds the size limit");
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ResultStoreError("stored object is not valid JSON");
    }
  };

  const loadResult = async (url: string): Promise<JobResult> => {
    const parsed = options.parseResult(await readJson(url));
    if (!parsed) throw new ResultStoreError("stored result is not a valid JobResult");
    return parsed;
  };

  const findResult = async (pathname: string): Promise<JobResult> => {
    let count = 0;
    for await (const blob of client.list(pathname)) {
      if (++count > MAX_LISTED_BLOBS)
        throw new ResultStoreError("result store listing exceeds the supported size");
      if (blob.pathname !== pathname) continue;
      if (blob.size > MAX_STORE_OBJECT_BYTES)
        throw new ResultStoreError("stored object exceeds the size limit");
      return loadResult(blob.url);
    }
    throw new ResultStoreError("stored object is missing");
  };

  const listEntries = async (scope: StoreScope): Promise<StoredEntry[]> => {
    const prefix = scopePrefix(scope);
    const results = new Map<string, StoreBlob>();
    const entryBlobs: StoreBlob[] = [];
    let count = 0;
    for await (const blob of client.list(prefix)) {
      if (++count > MAX_LISTED_BLOBS)
        throw new ResultStoreError("result store listing exceeds the supported size");
      if (!blob.pathname.startsWith(prefix)) continue;
      const directory = blob.pathname.slice(0, blob.pathname.lastIndexOf("/") + 1);
      if (blob.pathname === `${directory}result.json`) results.set(directory, blob);
      else if (blob.pathname === `${directory}entry.json`) entryBlobs.push(blob);
    }
    const entries: StoredEntry[] = [];
    for (const blob of entryBlobs) {
      const directory = blob.pathname.slice(0, blob.pathname.lastIndexOf("/") + 1);
      const result = results.get(directory);
      if (!result || blob.size > MAX_STORE_OBJECT_BYTES || result.size > MAX_STORE_OBJECT_BYTES)
        continue;
      let value: unknown;
      try {
        value = await readJson(blob.url);
      } catch {
        continue;
      }
      if (!isStoreEntry(value)) continue;
      entries.push({
        ...value,
        resultPathname: result.pathname,
        resultUrl: result.url,
        entryUrl: blob.url,
      });
    }
    return newestFirst(entries);
  };

  return {
    async publish(result, entry) {
      if (!isStoreEntry(entry)) throw new ResultStoreError("entry metadata is incomplete");
      if (entry.harness !== result.harness || entry.model !== result.model)
        throw new ResultStoreError("entry metadata does not describe the result");
      // Stored lineages are keyed by the fixed harness vocabulary; an agent label (see JobResult.contender) never names one.
      if (!isHarnessName(result.harness))
        throw new ResultStoreError(`result harness is not a known harness name: ${result.harness}`);
      const directory = entryDirectory(entry);
      const pathname = `${directory}result.json`;
      // The result is written first so a listed entry.json always has a readable sibling.
      const stored = await client.put(
        pathname,
        `${JSON.stringify(result, null, 2)}\n`,
        "application/json",
      );
      const published = await client.put(
        `${directory}entry.json`,
        `${JSON.stringify({ ...entry, resultUrl: stored.url }, null, 2)}\n`,
        "application/json",
      );
      return { url: stored.url, entryUrl: published.url, pathname };
    },
    listEntries,
    loadResult,
    findResult,
    async resolve(input) {
      const issues: string[] = [];
      const entries = await listEntries(input);
      const byHarness = new Map<string, StoredEntry[]>();
      for (const entry of entries) {
        if (!isEligibleEntry(entry, input)) continue;
        // Results published under an agent label (268a9c9, e.g. `v2[V2_DELEGATION=subagents]`) are not a harness lineage.
        if (!isHarnessName(entry.harness)) continue;
        if (entry.harness === input.harness && entry.source.revision === input.candidateRevision)
          continue;
        byHarness.set(entry.harness, [...(byHarness.get(entry.harness) ?? []), entry]);
      }
      const loadValid = async (harness: string, entry: StoredEntry): Promise<JobResult | null> => {
        let result: JobResult | undefined;
        try {
          result = await loadResult(entry.resultUrl);
        } catch {
          issues.push(
            `Skipped a ${harness} store entry published ${entry.publishedAt}: stored result is invalid or could not be read.`,
          );
          return null;
        }
        if (!isCompleteMeasuredResult(result)) {
          issues.push(
            `Skipped a ${harness} store entry published ${entry.publishedAt}: stored result is not a complete measured JobResult.`,
          );
          return null;
        }
        const measured = result.provenance?.modelVersion;
        if (
          input.modelVersion &&
          modelVersionKey(measured) !== modelVersionKey(input.modelVersion)
        ) {
          issues.push(
            `Skipped a ${harness} store entry published ${entry.publishedAt}: it measured ${measured ? formatModelVersion(measured, result.model) : `${result.model} with no recorded release`}, not ${formatModelVersion(input.modelVersion, input.model)}.`,
          );
          return null;
        }
        if (harness === input.harness && isEveFamily(harness)) {
          const wanted = [
            input.compaction?.strategy ?? null,
            input.compaction?.contextWindowTokens ?? null,
            input.compaction?.threshold ?? null,
          ];
          if (JSON.stringify(measuredCompaction(result)) === JSON.stringify(wanted)) return result;
          issues.push(
            `Skipped a ${harness} store entry published ${entry.publishedAt}: it measured a different compaction setup.`,
          );
          return null;
        }
        return result;
      };
      const newestValid = async (harness: string): Promise<StoredEntry | null> => {
        for (const entry of byHarness.get(harness) ?? []) {
          if (await loadValid(harness, entry)) return entry;
        }
        return null;
      };
      const poolLimit = Math.max(1, input.poolWindow ?? DEFAULT_POOL_WINDOW);
      const baselinePool: StoredEntry[] = [];
      let anchorEntry: StoredEntry | null = null;
      let anchorResult: JobResult | null = null;
      for (const entry of byHarness.get(input.harness) ?? []) {
        if (
          anchorEntry &&
          isEveFamily(input.harness) &&
          entry.source.revision !== anchorEntry.source.revision
        ) {
          break;
        }
        const loaded = await loadValid(input.harness, entry);
        if (!loaded) continue;
        if (!anchorResult) {
          anchorEntry = entry;
          anchorResult = loaded;
          baselinePool.push(entry);
          if (baselinePool.length >= poolLimit) break;
          continue;
        }
        if (!canPoolResults(anchorResult, loaded)) break;
        baselinePool.push(entry);
        if (baselinePool.length >= poolLimit) break;
      }
      const baseline = baselinePool[0] ?? null;
      const others = [...byHarness.keys()].filter((harness) => harness !== input.harness).sort();
      const references: StoredEntry[] = [];
      for (const harness of others) {
        if (references.length === MAX_REFERENCE_HARNESSES) {
          issues.push(
            `Reference harness ${harness} was not compared: at most ${MAX_REFERENCE_HARNESSES} reference harnesses are supported.`,
          );
          continue;
        }
        const entry = await newestValid(harness);
        if (entry) references.push(entry);
      }
      const resolution: {
        baseline: StoredEntry | null;
        baselinePool?: StoredEntry[];
        references: StoredEntry[];
        issues: string[];
      } = { baseline, references, issues };
      if (baselinePool.length > 1) resolution.baselinePool = baselinePool;
      return resolution;
    },
  };
}
