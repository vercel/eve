import { vercelBlob } from "eve/memory/file/vercel";
import type { DynamicContext } from "eve/skills";

import extension from "../extension.ts";
import { documentRepository } from "./document-repository.ts";
import { SkillStorageNotConfiguredError } from "./errors.ts";
import { SkillLifecycle } from "./lifecycle.ts";
import type { SkillRepository } from "./repository.ts";
import { defaultScopes } from "./scopes.ts";
import type { SkillScope, SkillScopeContext, StoredSkill } from "./types.ts";

type Config = typeof extension.config;

const LOAD_PREFIX = /^[a-z0-9][a-z0-9-]*$/;

const lifecycles = new WeakMap<Config, SkillLifecycle | null>();

function blobConfigured(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim() || process.env.BLOB_STORE_ID?.trim());
}

function repositoryFor(config: Config): SkillRepository | null {
  if (config.repository) return config.repository;
  const backend = config.storage ?? (blobConfigured() ? vercelBlob() : null);
  return backend ? documentRepository({ backend, namespace: config.namespace }) : null;
}

export function skillConfig(): Config {
  return extension.config;
}

export function skillLifecycle(): SkillLifecycle | null {
  const config = skillConfig();
  if (!lifecycles.has(config)) {
    const repository = repositoryFor(config);
    lifecycles.set(
      config,
      repository
        ? new SkillLifecycle({ repository, limits: config.limits, validator: config.validate })
        : null,
    );
  }
  return lifecycles.get(config) ?? null;
}

export function requireSkillLifecycle(): SkillLifecycle {
  const lifecycle = skillLifecycle();
  if (!lifecycle) throw new SkillStorageNotConfiguredError();
  return lifecycle;
}

export async function skillScopes(
  ctx: Omit<SkillScopeContext, "turn"> & { readonly turn?: { readonly id: string } | null },
): Promise<readonly SkillScope[]> {
  const scopes = await (skillConfig().scopes ?? defaultScopes)({
    session: {
      id: ctx.session.id,
      auth: ctx.session.auth,
      ...(ctx.session.parent !== undefined && { parent: ctx.session.parent }),
    },
    ...(ctx.turn != null && { turn: { id: ctx.turn.id } }),
    ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
  });
  const names = new Set<string>();
  const prefixes = new Set<string>();
  for (const scope of scopes) {
    const prefix = scope.loadPrefix ?? "";
    if (prefix !== "" && !LOAD_PREFIX.test(prefix)) {
      throw new Error(
        `[custom-skills] scope "${scope.name}" has load prefix "${prefix}"; use lowercase letters, digits, and hyphens.`,
      );
    }
    if (names.has(scope.name)) {
      throw new Error(`[custom-skills] two scopes share the name "${scope.name}".`);
    }
    if (prefixes.has(prefix)) {
      throw new Error(
        `[custom-skills] two scopes share the load prefix "${prefix}", so their skills could collide.`,
      );
    }
    names.add(scope.name);
    prefixes.add(prefix);
  }
  return scopes;
}

export interface ScopeSkills {
  readonly scope: SkillScope;
  readonly skills: readonly StoredSkill[];
  readonly unavailable?: true;
}

const MAX_CACHED_TURNS = 32;
const MAX_MEMO_BYTES = 768 * 1024;
const turnCaches = new WeakMap<SkillLifecycle, Map<string, Promise<ScopeSkills[]>>>();

async function readTurnSkills(
  lifecycle: SkillLifecycle,
  scopes: readonly SkillScope[],
): Promise<ScopeSkills[]> {
  return Promise.all(
    scopes.map(async (scope): Promise<ScopeSkills> => {
      try {
        const live = await lifecycle.listLive(scope);
        const skills = scope.filter ? live.filter(scope.filter) : live;
        return { scope, skills };
      } catch (error) {
        console.error("[custom-skills] could not load a scope's skills", {
          scope: scope.name,
          error,
        });
        return { scope, skills: [], unavailable: true };
      }
    }),
  );
}

function scopeSignature(scopes: readonly SkillScope[]) {
  return scopes.map(({ key, cacheKey, name, label, shared, loadPrefix }) => [
    key,
    cacheKey ?? null,
    name,
    label,
    shared,
    loadPrefix ?? null,
  ]);
}

function isSteered(ctx: Pick<DynamicContext, "session">): boolean {
  return (ctx.session.auth.steeredBy ?? []).length > 0;
}

function cachedTurnSkills(
  lifecycle: SkillLifecycle,
  sessionId: string,
  turnId: string,
  scopes: readonly SkillScope[],
  signature: ReturnType<typeof scopeSignature>,
): Promise<ScopeSkills[]> {
  let cache = turnCaches.get(lifecycle);
  if (!cache) turnCaches.set(lifecycle, (cache = new Map()));
  const key = JSON.stringify([sessionId, turnId, signature]);
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = readTurnSkills(lifecycle, scopes);
  cache.set(key, pending);
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
  });
  while (cache.size > MAX_CACHED_TURNS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return pending;
}

export async function loadMemoizedTurnSkills<T extends NonNullable<unknown>>(
  ctx: Pick<DynamicContext, "session" | "conversation" | "turn" | "memo">,
  project: (scopes: readonly ScopeSkills[]) => T,
): Promise<T> {
  const lifecycle = skillLifecycle();
  if (!lifecycle) return project([]);
  const resolved = await skillScopes(ctx);
  // Dynamic instructions and native skills run before each model call without
  // an approval step, so withhold non-shared scopes while another person's
  // message steers the turn — matching `steeredPersonalScopeApproval` on reads.
  const scopes = isSteered(ctx) ? resolved.filter((scope) => scope.shared) : resolved;
  if (scopes.length === 0) return project([]);
  if (ctx.turn === null) return project(await readTurnSkills(lifecycle, scopes));

  const turnId = ctx.turn.id;
  const signature = scopeSignature(scopes);
  const loaded = () => cachedTurnSkills(lifecycle, ctx.session.id, turnId, scopes, signature);
  let uncached: T | undefined;
  const memoized = await ctx.memo<T | null>([turnId, signature], async () => {
    const turnSkills = await loaded();
    const value = project(turnSkills);
    uncached = value;
    if (
      turnSkills.some((scope) => scope.unavailable === true) ||
      Buffer.byteLength(JSON.stringify(value)) > MAX_MEMO_BYTES
    ) {
      return null;
    }
    return value;
  });
  return memoized ?? uncached ?? project(await loaded());
}
