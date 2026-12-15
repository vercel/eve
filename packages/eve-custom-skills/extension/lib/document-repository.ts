import { randomUUID } from "node:crypto";

import { MemoryDocumentConflictError, type MemoryDocumentBackend } from "eve/memory/file";
import { z } from "zod";

import {
  SkillConflictError,
  SkillLifecycleError,
  SkillNotFoundError,
  SkillStorageCorruptError,
} from "./errors.ts";
import type {
  AppendVersionRequest,
  AppendVersionResult,
  RemoveSkillsResult,
  SkillCatalog,
  SkillHead,
  SkillHeadUpdate,
  SkillRepository,
  SkillVersionRecord,
  SkillVersionRef,
} from "./repository.ts";
import { SKILL_APPLICATION_MODES, type SkillScope } from "./types.ts";

const LAYOUT = "v1";
const SCHEMA_VERSION = 1;
const MAX_CONFLICT_RETRIES = 8;
const MAX_REMEMBERED_VERSION_KEYS = 4096;

const versionEntrySchema = z.object({
  version: z.number().int().positive(),
  key: z.string(),
  idempotencyKey: z.string().optional(),
});

const skillEntrySchema = z.object({
  name: z.string(),
  liveVersion: z.number().int().positive().nullable(),
  applicationMode: z.enum(SKILL_APPLICATION_MODES),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  versions: z.array(versionEntrySchema).min(1),
});

const catalogSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    skills: z.record(z.string(), z.unknown()),
  })
  .transform(({ schemaVersion, skills }) => {
    const valid: Record<string, SkillEntry> = Object.create(null);
    const unreadable: Record<string, unknown> = Object.create(null);
    for (const [id, raw] of Object.entries(skills)) {
      const parsed = skillEntrySchema.safeParse(raw);
      if (parsed.success) valid[id] = parsed.data;
      else {
        console.warn("[custom-skills] skipping an unreadable catalog entry", { id });
        unreadable[id] = raw;
      }
    }
    return { schemaVersion, skills: valid, unreadable };
  });

const scopeEntrySchema = z.object({
  name: z.string(),
  label: z.string(),
  shared: z.boolean(),
  readOnly: z.boolean().optional(),
  loadPrefix: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  path: z.string(),
  updatedAt: z.string(),
});

const indexSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  scopes: z.record(z.string(), scopeEntrySchema),
});

const versionDocumentSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  description: z.string(),
  markdown: z.string(),
  applicationMode: z.enum(SKILL_APPLICATION_MODES),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  checksum: z.string(),
  validation: z.object({
    valid: z.boolean(),
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
  savedBy: z.object({ principalId: z.string().nullable(), label: z.string() }),
  createdAt: z.string(),
});

type SkillEntry = z.infer<typeof skillEntrySchema>;
type Catalog = z.output<typeof catalogSchema>;

function serializeCatalog({ schemaVersion, skills, unreadable }: Catalog): string {
  return JSON.stringify({ schemaVersion, skills: { ...unreadable, ...skills } });
}

function emptyCatalog(): Catalog {
  return {
    schemaVersion: SCHEMA_VERSION,
    skills: Object.create(null),
    unreadable: Object.create(null),
  };
}
type ScopeIndex = z.infer<typeof indexSchema>;
type VersionDocument = z.infer<typeof versionDocumentSchema>;

/** Where the custom skills extension keeps each user's skill documents. */
export interface DocumentRepositoryOptions {
  /** Any versioned document store, such as `vercelBlob()` or `inMemory()` from `eve/memory/file`. */
  readonly backend: MemoryDocumentBackend;
  /**
   * Key prefix for every document. Give each agent that shares a store its
   * own namespace, or they share every user's skills. Defaults to `custom-skills`.
   */
  readonly namespace?: string;
  readonly now?: () => Date;
}

export function encodePathSegment(value: string): string {
  let encoded = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    encoded += /[A-Za-z0-9_-]/.test(char) ? char : `~${byte.toString(16).padStart(2, "0")}`;
  }
  return encoded;
}

/**
 * Stores skills in a memory document backend, in a layout meant to be read by
 * other tools as well as this repository:
 *
 * ```text
 * <namespace>/v1/index.json                               every scope, with its descriptor
 * <namespace>/v1/scopes/<scope key>/catalog.json          the scope's skills by ID, and their version indexes
 * <namespace>/v1/scopes/<scope key>/skills/<id>/<uuid>.json  one immutable version
 * ```
 *
 * Scope keys and skill IDs are encoded with `encodePathSegment`. The index
 * makes the store listable, through `listScopes`, even on backends that can't
 * list keys. Catalog writes are compare-and-swap, and the catalog's version is
 * the scope's revision. A version's content is written before the catalog
 * entry that numbers it. Removing a skill overwrites its version documents
 * with an empty tombstone, because the backend has no delete; a backend that
 * keeps object history still holds the old content.
 */
export function documentRepository(options: DocumentRepositoryOptions): SkillRepository {
  return new DocumentSkillRepository(options);
}

function dictionary<T>(record: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, record);
}

function toHead(id: string, entry: SkillEntry): SkillHead {
  return {
    id,
    name: entry.name,
    liveVersion: entry.liveVersion,
    latestVersion: entry.versions.at(-1)?.version ?? 0,
    applicationMode: entry.applicationMode,
    ...(entry.tags !== undefined && { tags: entry.tags }),
    ...(entry.metadata !== undefined && { metadata: entry.metadata }),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function toRecord(version: number, document: VersionDocument): SkillVersionRecord {
  const { schemaVersion: _schemaVersion, ...record } = document;
  return { version, ...record };
}

function conflictMessage(name: string, current: number | null, expected: number | null): string {
  if (current === null) return `Skill "${name}" no longer exists. Read it again before saving.`;
  if (expected === null) return `A skill named "${name}" already exists.`;
  return `Skill "${name}" changed: its latest version is ${current}, not ${expected}. Read it again before saving.`;
}

function scopeDescriptor(scope: SkillScope, path: string) {
  return {
    name: scope.name,
    label: scope.label,
    shared: scope.shared,
    ...(scope.readOnly !== undefined && { readOnly: scope.readOnly }),
    ...(scope.loadPrefix !== undefined && { loadPrefix: scope.loadPrefix }),
    ...(scope.metadata !== undefined && { metadata: { ...scope.metadata } }),
    path,
  };
}

class DocumentSkillRepository implements SkillRepository {
  readonly #backend: MemoryDocumentBackend;
  readonly #root: string;
  readonly #now: () => Date;
  readonly #signal = new AbortController().signal;
  readonly #indexed = new Map<string, string>();
  readonly #scopeVersionKeys = new Map<string, Map<string, string>>();
  #rememberedVersionKeyCount = 0;

  constructor(options: DocumentRepositoryOptions) {
    this.#backend = options.backend;
    this.#root = `${options.namespace ?? "custom-skills"}/${LAYOUT}`;
    this.#now = options.now ?? (() => new Date());
  }

  #scopePath(scope: SkillScope): string {
    return `scopes/${encodePathSegment(scope.key)}`;
  }

  #catalogKey(scope: SkillScope): string {
    return `${this.#root}/${this.#scopePath(scope)}/catalog.json`;
  }

  async #read<T>(
    key: string,
    schema: z.ZodType<T, unknown>,
  ): Promise<{ value: T; version: string } | null> {
    const document = await this.#backend.read({ key, signal: this.#signal });
    if (!document || document.content === "") return null;
    let parsed: z.ZodSafeParseResult<T> | undefined;
    try {
      parsed = schema.safeParse(JSON.parse(document.content));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) {
      console.error("[custom-skills] unreadable document", { key });
      throw new SkillStorageCorruptError();
    }
    return { value: parsed.data, version: document.version };
  }

  async #update<T, R>(input: {
    readonly key: string;
    readonly schema: z.ZodType<T, unknown>;
    readonly empty: () => T;
    readonly change: (value: T) => R;
    readonly serialize?: (value: T) => string;
    readonly expectedVersion?: string | null;
  }): Promise<R> {
    const serialize = input.serialize ?? ((value: T) => JSON.stringify(value));
    for (let attempt = 1; ; attempt += 1) {
      const current = await this.#read(input.key, input.schema);
      const version = current?.version ?? null;
      if (input.expectedVersion !== undefined && version !== input.expectedVersion) {
        throw new SkillConflictError(
          "The skills in this scope changed while this change was checked. Try again.",
        );
      }
      const value = current?.value ?? input.empty();
      const before = serialize(value);
      const result = input.change(value);
      const after = serialize(value);
      if (after === before) return result;
      try {
        await this.#backend.write({
          key: input.key,
          content: after,
          expectedVersion: version,
          signal: this.#signal,
        });
        return result;
      } catch (error) {
        if (!MemoryDocumentConflictError.is(error) || attempt >= MAX_CONFLICT_RETRIES) throw error;
      }
    }
  }

  async #readCatalog(scope: SkillScope): Promise<{
    catalog: Catalog;
    version: string | null;
    versionKeys: Map<string, string> | undefined;
  }> {
    const read = await this.#read(this.#catalogKey(scope), catalogSchema);
    const versionKeys = this.#rememberCatalogVersionKeys(scope, read?.value ?? null);
    return read
      ? { catalog: read.value, version: read.version, versionKeys }
      : { catalog: emptyCatalog(), version: null, versionKeys };
  }

  #forgetScopeVersionKeys(scopeKey: string): void {
    const previous = this.#scopeVersionKeys.get(scopeKey);
    if (!previous) return;
    this.#rememberedVersionKeyCount -= previous.size;
    this.#scopeVersionKeys.delete(scopeKey);
  }

  #rememberCatalogVersionKeys(
    scope: SkillScope,
    catalog: Catalog | null,
  ): Map<string, string> | undefined {
    this.#forgetScopeVersionKeys(scope.key);
    if (!catalog) return undefined;
    const keys = new Map<string, string>();
    for (const [id, entry] of Object.entries(catalog.skills)) {
      for (const { version, key } of entry.versions) {
        keys.set(`${id}\0${version}`, key);
      }
    }
    if (keys.size === 0) return undefined;
    this.#scopeVersionKeys.set(scope.key, keys);
    this.#rememberedVersionKeyCount += keys.size;
    while (
      this.#rememberedVersionKeyCount > MAX_REMEMBERED_VERSION_KEYS &&
      this.#scopeVersionKeys.size > 1
    ) {
      this.#forgetScopeVersionKeys(this.#scopeVersionKeys.keys().next().value!);
    }
    return keys;
  }

  #updateCatalog<T>(
    scope: SkillScope,
    change: (catalog: Catalog) => T,
    expectedRevision?: string | null,
  ): Promise<T> {
    return this.#update({
      key: this.#catalogKey(scope),
      schema: catalogSchema,
      empty: emptyCatalog,
      change,
      serialize: serializeCatalog,
      ...(expectedRevision !== undefined && { expectedVersion: expectedRevision }),
    });
  }

  async #index(scope: SkillScope): Promise<void> {
    const descriptor = scopeDescriptor(scope, this.#scopePath(scope));
    const serialized = JSON.stringify(descriptor);
    if (this.#indexed.get(scope.key) === serialized) return;
    await this.#update({
      key: `${this.#root}/index.json`,
      schema: indexSchema,
      empty: (): ScopeIndex => ({ schemaVersion: SCHEMA_VERSION, scopes: {} }),
      change: (index) => {
        index.scopes = dictionary(index.scopes);
        const existing = index.scopes[scope.key];
        if (existing) {
          const { updatedAt: _updatedAt, ...rest } = existing;
          if (JSON.stringify(rest) === serialized) return;
        }
        index.scopes[scope.key] = { ...descriptor, updatedAt: this.#now().toISOString() };
      },
    });
    this.#indexed.set(scope.key, serialized);
  }

  async #readVersion(key: string): Promise<VersionDocument | null> {
    try {
      return (await this.#read(key, versionDocumentSchema))?.value ?? null;
    } catch (error) {
      if (!(error instanceof SkillStorageCorruptError)) throw error;
      console.warn("[custom-skills] skipping an unreadable skill version", { key });
      return null;
    }
  }

  async #tombstone(key: string): Promise<void> {
    try {
      const document = await this.#backend.read({ key, signal: this.#signal });
      if (!document || document.content === "") return;
      await this.#backend.write({
        key,
        content: "",
        expectedVersion: document.version,
        signal: this.#signal,
      });
    } catch (error) {
      console.warn("[custom-skills] could not clear a removed skill version", error);
    }
  }

  async #replay(
    id: string,
    entry: SkillEntry,
    idempotencyKey: string | undefined,
  ): Promise<AppendVersionResult | null> {
    if (idempotencyKey === undefined) return null;
    const saved = entry.versions.find((version) => version.idempotencyKey === idempotencyKey);
    if (!saved) return null;
    const document = await this.#readVersion(saved.key);
    if (!document) return null;
    return { head: toHead(id, entry), version: toRecord(saved.version, document), replayed: true };
  }

  async listScopes(): Promise<SkillScope[]> {
    const index = await this.#read(`${this.#root}/index.json`, indexSchema);
    return Object.entries(index?.value.scopes ?? {}).map(
      ([key, { path: _path, updatedAt: _updatedAt, metadata, ...scope }]) => ({
        ...scope,
        key,
        ...(metadata !== undefined && { metadata }),
      }),
    );
  }

  async listHeads(scope: SkillScope): Promise<SkillCatalog> {
    const { catalog, version } = await this.#readCatalog(scope);
    return {
      heads: Object.entries(catalog.skills).map(([id, entry]) => toHead(id, entry)),
      revision: version,
    };
  }

  async getHead(scope: SkillScope, name: string): Promise<SkillHead | null> {
    const { catalog } = await this.#readCatalog(scope);
    const found = Object.entries(catalog.skills).find(([, entry]) => entry.name === name);
    return found ? toHead(found[0], found[1]) : null;
  }

  async listVersions(scope: SkillScope, id: string): Promise<SkillVersionRecord[]> {
    const { catalog } = await this.#readCatalog(scope);
    const entry = catalog.skills[id];
    if (!entry) return [];
    const documents = await Promise.all(
      entry.versions.map(async ({ version, key }) => {
        const document = await this.#readVersion(key);
        return document ? toRecord(version, document) : null;
      }),
    );
    return documents.filter((record): record is SkillVersionRecord => record !== null);
  }

  async getVersions(
    scope: SkillScope,
    refs: readonly SkillVersionRef[],
  ): Promise<Array<SkillVersionRecord | null>> {
    if (refs.length === 0) return [];
    const lookup = (scoped: Map<string, string> | undefined) =>
      refs.map(({ id, version }) => scoped?.get(`${id}\0${version}`));
    const cached = this.#scopeVersionKeys.get(scope.key);
    let keys = cached ? lookup(cached) : undefined;
    if (cached && keys?.every((key) => key !== undefined)) {
      this.#scopeVersionKeys.delete(scope.key);
      this.#scopeVersionKeys.set(scope.key, cached);
    } else {
      const { versionKeys } = await this.#readCatalog(scope);
      keys = lookup(versionKeys);
    }
    return Promise.all(
      refs.map(async ({ version }, index) => {
        const key = keys[index];
        if (key === undefined) return null;
        const document = await this.#readVersion(key);
        return document ? toRecord(version, document) : null;
      }),
    );
  }

  async appendVersion(
    scope: SkillScope,
    request: AppendVersionRequest,
  ): Promise<AppendVersionResult> {
    const { id, name } = request;
    const { catalog } = await this.#readCatalog(scope);
    const existing = catalog.skills[id];
    if (existing) {
      const replay = await this.#replay(id, existing, request.idempotencyKey);
      if (replay) return replay;
    }
    const current = existing ? (existing.versions.at(-1)?.version ?? 0) : null;
    if (request.expectedLatest !== current) {
      throw new SkillConflictError(conflictMessage(name, current, request.expectedLatest));
    }
    await this.#index(scope);

    const createdAt = this.#now().toISOString();
    const { tags: versionTags, metadata: versionMetadata, ...versionRest } = request.version;
    const document: VersionDocument = {
      schemaVersion: SCHEMA_VERSION,
      ...versionRest,
      ...(versionTags !== undefined && { tags: [...versionTags] }),
      ...(versionMetadata !== undefined && { metadata: { ...versionMetadata } }),
      validation: {
        ...request.version.validation,
        errors: [...request.version.validation.errors],
        warnings: [...request.version.validation.warnings],
      },
      createdAt,
    };
    const key = `${this.#root}/${this.#scopePath(scope)}/skills/${encodePathSegment(id)}/${randomUUID()}.json`;
    await this.#backend.write({
      key,
      content: JSON.stringify(document),
      expectedVersion: null,
      signal: this.#signal,
    });

    try {
      const outcome = await this.#updateCatalog(
        scope,
        (latest) => {
          const entry = latest.skills[id];
          const replayed = entry?.versions.find(
            (version) =>
              request.idempotencyKey !== undefined &&
              version.idempotencyKey === request.idempotencyKey,
          );
          if (entry && replayed) return { entry, version: replayed.version, replayed: true };
          const latestVersion = entry ? (entry.versions.at(-1)?.version ?? 0) : null;
          if (request.expectedLatest !== latestVersion) {
            throw new SkillConflictError(
              conflictMessage(name, latestVersion, request.expectedLatest),
            );
          }
          if (
            entry === undefined &&
            Object.values(latest.skills).some((other) => other.name === name)
          ) {
            throw new SkillConflictError(conflictMessage(name, 0, null));
          }
          const version = (latestVersion ?? 0) + 1;
          const saved: z.infer<typeof versionEntrySchema> = { version, key };
          if (request.idempotencyKey !== undefined) saved.idempotencyKey = request.idempotencyKey;
          const nextTags = request.activate ? versionTags : (entry?.tags ?? versionTags);
          const nextMetadata = request.activate
            ? versionMetadata
            : (entry?.metadata ?? versionMetadata);
          const next: SkillEntry = {
            name: entry?.name ?? name,
            liveVersion: request.activate ? version : (entry?.liveVersion ?? null),
            applicationMode: request.activate
              ? request.version.applicationMode
              : (entry?.applicationMode ?? request.version.applicationMode),
            ...(nextTags !== undefined && { tags: [...nextTags] }),
            ...(nextMetadata !== undefined && { metadata: { ...nextMetadata } }),
            createdAt: entry?.createdAt ?? createdAt,
            updatedAt: createdAt,
            versions: [...(entry?.versions ?? []), saved],
          };
          latest.skills[id] = next;
          return { entry: next, version, replayed: false };
        },
        request.expectedRevision,
      );
      if (outcome.replayed) {
        await this.#tombstone(key);
        const replay = await this.#replay(id, outcome.entry, request.idempotencyKey);
        if (replay) return replay;
        throw new SkillLifecycleError(`Skill "${name}" lost a replayed version.`);
      }
      return {
        head: toHead(id, outcome.entry),
        version: toRecord(outcome.version, document),
        replayed: false,
      };
    } catch (error) {
      const committed = await this.#committedVersion(scope, id, key).catch(
        () => "unknown" as const,
      );
      if (committed === "unknown") throw error;
      if (committed !== undefined) {
        return {
          head: toHead(id, committed.entry),
          version: toRecord(committed.version, document),
          replayed: false,
        };
      }
      await this.#tombstone(key);
      throw error;
    }
  }

  async #committedVersion(
    scope: SkillScope,
    id: string,
    key: string,
  ): Promise<{ entry: SkillEntry; version: number } | undefined> {
    const { catalog } = await this.#readCatalog(scope);
    const entry = catalog.skills[id];
    const saved = entry?.versions.find((version) => version.key === key);
    return entry && saved ? { entry, version: saved.version } : undefined;
  }

  async updateHead(scope: SkillScope, update: SkillHeadUpdate): Promise<SkillHead> {
    const { id } = update;
    const entry = await this.#updateCatalog(
      scope,
      (catalog) => {
        const current = catalog.skills[id];
        if (!current) throw new SkillNotFoundError(id);
        const next: SkillEntry = { ...current, updatedAt: this.#now().toISOString() };
        if (update.liveVersion !== undefined) next.liveVersion = update.liveVersion;
        if (update.applicationMode !== undefined) next.applicationMode = update.applicationMode;
        if (update.tags !== undefined) next.tags = [...update.tags];
        if (update.metadata !== undefined) next.metadata = { ...update.metadata };
        catalog.skills[id] = next;
        return next;
      },
      update.expectedRevision,
    );
    return toHead(id, entry);
  }

  async remove(scope: SkillScope, ids: readonly string[]): Promise<RemoveSkillsResult> {
    let removed: Array<{ id: string; keys: string[] }>;
    try {
      removed = await this.#updateCatalog(scope, (catalog) => {
        const entries: Array<{ id: string; keys: string[] }> = [];
        for (const id of new Set(ids)) {
          const entry = catalog.skills[id];
          if (!entry) continue;
          entries.push({ id, keys: entry.versions.map(({ key }) => key) });
          delete catalog.skills[id];
        }
        return entries;
      });
    } finally {
      if (ids.length > 0) this.#forgetScopeVersionKeys(scope.key);
    }
    await Promise.all(removed.flatMap(({ keys }) => keys.map((key) => this.#tombstone(key))));
    const removedIds = new Set(removed.map(({ id }) => id));
    return {
      removed: [...removedIds],
      notFound: [...new Set(ids)].filter((id) => !removedIds.has(id)),
    };
  }
}
