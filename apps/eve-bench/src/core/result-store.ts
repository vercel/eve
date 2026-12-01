import { z } from "zod";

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

export const storeEntrySchema = z.object({
  schemaVersion: z.literal(RESULT_STORE_SCHEMA_VERSION),
  repository: z.string().min(1),
  harness: z.string().min(1),
  model: z.string().min(1),
  dataset: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    commit: z.string().min(1),
  }),
  source: z.object({ revision: z.string().min(1), path: z.string().min(1) }),
  run: z.object({
    id: z.string().min(1),
    attempt: z.number().int().positive(),
    url: z.string().min(1),
    event: z.string().min(1),
    ref: z.string(),
  }),
  runnerRevision: z.string().min(1),
  task: z.string().min(1).nullable(),
  attempts: z.number().int().positive(),
  publishedAt: z
    .string()
    .min(1)
    .refine((value) => !Number.isNaN(Date.parse(value))),
  resultUrl: z.string().min(1),
});

/** A listed entry; `resultUrl` is the listed result blob URL, whatever entry.json claimed. */
export const storedEntrySchema = storeEntrySchema.extend({
  resultPathname: z.string().min(1),
  entryUrl: z.string().min(1),
});

export type StoreEntry = z.infer<typeof storeEntrySchema>;
export type StoredEntry = z.infer<typeof storedEntrySchema>;

export const storeScopeSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
  dataset: z.object({ name: z.string().min(1), version: z.string().min(1) }),
  model: z.string().min(1),
});

export type StoreScope = z.infer<typeof storeScopeSchema>;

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
}

export interface Resolution {
  baseline: StoredEntry | null;
  /** Newest compatible stored baseline runs (newest first, starting with `baseline`), up to `poolWindow`. */
  baselinePool?: StoredEntry[];
  references: StoredEntry[];
  /** Human-readable notes about entries that were skipped; never include store internals. */
  issues: string[];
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

export function isStoreEntry(value: unknown): value is StoreEntry {
  return storeEntrySchema.safeParse(value).success;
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
  const attempts = result.provenance?.execution?.attempts ?? 0;
  if (!Number.isInteger(attempts) || attempts <= 0) return false;
  const tasks = Object.keys(result.provenance?.verifiers ?? {});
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
    for (let attempt = 1; attempt <= attempts; attempt++)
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

export type ResultStore = ReturnType<typeof createResultStore>;

export function createResultStore(client: BlobClient, options: ResultStoreOptions) {
  async function* listBlobs(prefix: string): AsyncIterable<StoreBlob> {
    let count = 0;
    for await (const blob of client.list(prefix)) {
      if (++count > MAX_LISTED_BLOBS)
        throw new ResultStoreError("result store listing exceeds the supported size");
      yield blob;
    }
  }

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

  const listEntries = async (scope: StoreScope): Promise<StoredEntry[]> => {
    const prefix = scopePrefix(scope);
    const results = new Map<string, StoreBlob>();
    const entryBlobs: StoreBlob[] = [];
    const directoryOf = (blob: StoreBlob) =>
      blob.pathname.slice(0, blob.pathname.lastIndexOf("/") + 1);
    for await (const blob of listBlobs(prefix)) {
      if (!blob.pathname.startsWith(prefix)) continue;
      const directory = directoryOf(blob);
      if (blob.pathname === `${directory}result.json`) results.set(directory, blob);
      else if (blob.pathname === `${directory}entry.json`) entryBlobs.push(blob);
    }
    const entries: StoredEntry[] = [];
    for (const blob of entryBlobs) {
      const result = results.get(directoryOf(blob));
      if (!result || blob.size > MAX_STORE_OBJECT_BYTES || result.size > MAX_STORE_OBJECT_BYTES)
        continue;
      const value = await readJson(blob.url).catch(() => undefined);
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
    async publish(
      result: JobResult,
      entry: StoreEntry,
    ): Promise<{ url: string; entryUrl: string; pathname: string }> {
      if (!isStoreEntry(entry)) throw new ResultStoreError("entry metadata is incomplete");
      if (entry.harness !== result.harness || entry.model !== result.model)
        throw new ResultStoreError("entry metadata does not describe the result");
      if (!isHarnessName(result.harness))
        throw new ResultStoreError(`result harness is not a known harness name: ${result.harness}`);
      const directory = entryDirectory(entry);
      const pathname = `${directory}result.json`;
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
    /** Load and validate the result blob at a listed URL. */
    loadResult,
    /** Locate a `result.json` by exact store pathname (via listing) and load it; never requests a raw pathname. */
    async findResult(pathname: string): Promise<JobResult> {
      for await (const blob of listBlobs(pathname)) {
        if (blob.pathname !== pathname) continue;
        if (blob.size > MAX_STORE_OBJECT_BYTES)
          throw new ResultStoreError("stored object exceeds the size limit");
        return loadResult(blob.url);
      }
      throw new ResultStoreError("stored object is missing");
    },
    async resolve(input: ResolveInput): Promise<Resolution> {
      const issues: string[] = [];
      const byHarness = new Map<string, StoredEntry[]>();
      for (const entry of await listEntries(input)) {
        if (!isEligibleEntry(entry, input) || !isHarnessName(entry.harness)) continue;
        if (entry.harness === input.harness && entry.source.revision === input.candidateRevision)
          continue;
        byHarness.set(entry.harness, [...(byHarness.get(entry.harness) ?? []), entry]);
      }
      const loadValid = async (harness: string, entry: StoredEntry): Promise<JobResult | null> => {
        const skip = (reason: string) => {
          issues.push(`Skipped a ${harness} store entry published ${entry.publishedAt}: ${reason}`);
          return null;
        };
        const result = await loadResult(entry.resultUrl).catch(() => undefined);
        if (!result) return skip("stored result is invalid or could not be read.");
        if (!isCompleteMeasuredResult(result))
          return skip("stored result is not a complete measured JobResult.");
        const measured = result.provenance?.modelVersion;
        if (input.modelVersion && modelVersionKey(measured) !== modelVersionKey(input.modelVersion))
          return skip(
            `it measured ${measured ? formatModelVersion(measured, result.model) : `${result.model} with no recorded release`}, not ${formatModelVersion(input.modelVersion, input.model)}.`,
          );
        return result;
      };
      const poolLimit = Math.max(1, input.poolWindow ?? DEFAULT_POOL_WINDOW);
      const baselinePool: StoredEntry[] = [];
      let anchor: JobResult | undefined;
      for (const entry of byHarness.get(input.harness) ?? []) {
        if (baselinePool.length >= poolLimit) break;
        const first = baselinePool[0];
        if (first && isEveFamily(input.harness) && entry.source.revision !== first.source.revision)
          break;
        const loaded = await loadValid(input.harness, entry);
        if (!loaded) continue;
        if (anchor && !canPoolResults(anchor, loaded)) break;
        anchor ??= loaded;
        baselinePool.push(entry);
      }
      const references: StoredEntry[] = [];
      const others = [...byHarness.keys()].filter((harness) => harness !== input.harness).sort();
      for (const harness of others) {
        if (references.length === MAX_REFERENCE_HARNESSES) {
          issues.push(
            `Reference harness ${harness} was not compared: at most ${MAX_REFERENCE_HARNESSES} reference harnesses are supported.`,
          );
          continue;
        }
        for (const entry of byHarness.get(harness) ?? []) {
          if (!(await loadValid(harness, entry))) continue;
          references.push(entry);
          break;
        }
      }
      const resolution: Resolution = { baseline: baselinePool[0] ?? null, references, issues };
      if (baselinePool.length > 1) resolution.baselinePool = baselinePool;
      return resolution;
    },
  };
}
