import type { AgentSourceOwner } from "#shared/agent-source.js";
import { activeAlsContext, type ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import {
  DynamicSkillSandboxKey,
  SandboxKey,
  type DurableDynamicSkillMetadata,
} from "#context/keys.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import type { AuthoredSkillsSnapshot } from "#execution/skills/harness.js";
import { skillFilePath } from "#execution/skills/instructions.js";
import { announcementDigest } from "#harness/announcements.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { ResolvedDynamicDefinition } from "#compiler/types.js";
import type { SandboxState } from "#sandbox/state.js";
import { SKILL_NAME_PATTERN, SKILL_NAME_RULE } from "#shared/grammar.js";
import { parseJsonValue } from "#shared/json.js";
import { isBrandedSkillEntry, type SkillPackageDefinition } from "#shared/skill-definition.js";
import type { CatalogSkill } from "#shared/step-catalog.js";
import {
  type MaterializableSkillPackage,
  normalizeSkillPackage,
  removeSkillPackageFromSandbox,
  skillPackageRevision,
  stripSkillFrontmatter,
  writeSkillPackagesToSandbox,
} from "#sandbox/skill-package.js";
import { getSessionSkillsRoot } from "#sandbox/runtime/internal-shell.js";
import {
  MODEL_HOST_SKILL_ROOT,
  MODEL_SKILL_ROOT,
  resolveSandboxSkillWritePath,
} from "#sandbox/skill-paths.js";
import { authoredEvaluate, dynamicLayer, mergeSkills, slotsOf } from "#definitions/cached-slot.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { namedEntries, type EntryKind } from "#definitions/named.js";

export function owningSandboxProviderOf(container: Pick<ContextReader, "get">): string | undefined {
  const sandbox = container.get(SessionAgentKey)?.config?.sandbox;
  if (sandbox !== null && typeof sandbox === "object" && "provider" in sandbox) {
    return typeof sandbox.provider === "string" ? sandbox.provider : undefined;
  }
  if (
    sandbox !== null &&
    typeof sandbox === "object" &&
    "environment" in sandbox &&
    sandbox.environment !== null &&
    typeof sandbox.environment === "object" &&
    "provider" in sandbox.environment
  ) {
    return typeof sandbox.environment.provider === "string"
      ? sandbox.environment.provider
      : undefined;
  }
  return undefined;
}

export function modelSkillRootForProvider(provider: string | undefined): string {
  return provider === "host" || provider === "just-bash" ? MODEL_HOST_SKILL_ROOT : MODEL_SKILL_ROOT;
}

export function modelSkillRootOf(container: Pick<ContextReader, "get">): string {
  const access = container.get(SandboxKey);
  const peeked = access?.peek?.();
  if (peeked != null && getSessionSkillsRoot(peeked) !== undefined) {
    return MODEL_HOST_SKILL_ROOT;
  }
  const resolved = access?.resolvedProviderName?.();
  if (resolved !== undefined) {
    return modelSkillRootForProvider(resolved);
  }
  return modelSkillRootForProvider(owningSandboxProviderOf(container));
}

export interface StaticSkillEntry {
  readonly content: string;
  readonly deferred?: boolean;
  readonly description: string;
  readonly name: string;
  readonly owner?: AgentSourceOwner;
  readonly sourceId?: string;
}

export interface SkillsLayerOptions {
  readonly nodeId?: string;
  readonly sandboxProvider?: string;
  readonly skills?: readonly StaticSkillEntry[];
  readonly syncStaticToSandbox?: (access: SandboxAccess) => ReadonlySet<string>;
}

function resolveStaticSkillEntries(
  ctx: Pick<ContextReader, "get"> | undefined,
  options?: SkillsLayerOptions,
): { readonly entries: Map<string, CatalogSkill>; readonly skillRoot: string } {
  const own: readonly StaticSkillEntry[] = options?.skills ?? [];
  const nodeId = options?.nodeId ?? ctx?.get(SessionAgentKey)?.nodeId ?? null;
  const skillRoot =
    options !== undefined && options.sandboxProvider !== "default"
      ? modelSkillRootForProvider(options.sandboxProvider)
      : ctx !== undefined
        ? modelSkillRootOf(ctx)
        : modelSkillRootForProvider(options?.sandboxProvider);
  const syncStatic = options?.syncStaticToSandbox;
  const sandboxAccess =
    syncStatic === undefined || ctx === undefined ? undefined : ctx.get(SandboxKey);
  const syncedNames =
    syncStatic !== undefined && sandboxAccess !== undefined ? syncStatic(sandboxAccess) : undefined;
  const entries = new Map<string, CatalogSkill>(
    own.map((skill) => {
      const includePath =
        syncStatic === undefined || (syncedNames !== undefined && syncedNames.has(skill.name));
      return [
        skill.name,
        {
          deferred: skill.deferred === true,
          description: skill.description,
          markdown: skill.content,
          name: skill.name,
          ...(includePath && { path: skillFilePath(skill.name, skillRoot) }),
          ...(skill.owner !== undefined &&
            skill.sourceId !== undefined && {
              provenance: {
                identity: skill.sourceId,
                revision: announcementDigest("skill", skill.content),
                scope: staticSkillScope(skill.owner, nodeId),
              },
            }),
        },
      ];
    }),
  );
  return { entries, skillRoot };
}

function toCatalogDynamicSkill(
  skill: DurableDynamicSkillMetadata,
  source: string,
  hasSandbox: boolean,
  skillRoot: string,
): CatalogSkill {
  return {
    deferred: skill.deferred === true,
    description: skill.description,
    markdown: stripSkillFrontmatter(skill.markdown),
    name: skill.name,
    path:
      hasSandbox && skill.revision !== undefined ? skillFilePath(skill.name, skillRoot) : undefined,
    source,
  };
}

export function readSkillsForPlan(
  options?: SkillsLayerOptions & { readonly orderedDynamicIds?: readonly string[] },
  ctx: Pick<ContextReader, "get"> | undefined = activeAlsContext(),
): AuthoredSkillsSnapshot {
  const { entries: staticEntries, skillRoot } = resolveStaticSkillEntries(ctx, options);
  if (ctx === undefined) return { entries: staticEntries, skillRoot };
  const hasSandbox = ctx.get(SandboxKey) !== undefined;
  const entries = new Map<string, CatalogSkill>();
  for (const { id, skills } of ownedSkills(ctx, options?.orderedDynamicIds)) {
    for (const skill of skills) {
      entries.set(skill.name, toCatalogDynamicSkill(skill, id, hasSandbox, skillRoot));
    }
  }
  for (const [name, skill] of staticEntries) {
    if (!entries.has(name)) entries.set(name, skill);
  }
  return { entries, skillRoot };
}

export function skillsLayerFor(options?: SkillsLayerOptions): HarnessLayer {
  return {
    id: "eve.skills",
    label: "the agent's skills",
    resolveTools: async (run, below) => {
      const lower = await below();
      const { entries: added } = resolveStaticSkillEntries(run.container, options);
      return { ...lower, skills: mergeSkills(lower.skills, added) };
    },
  };
}

function staticSkillScope(owner: AgentSourceOwner, nodeId: string | null): string {
  switch (owner.kind) {
    case "application":
      return JSON.stringify([owner.kind, nodeId]);
    case "extension":
      return JSON.stringify([owner.kind, nodeId, owner.mountId, owner.packageName]);
    case "framework":
      return JSON.stringify([owner.kind, nodeId, owner.feature]);
  }
}

export interface DynamicSkillLayerOptions {
  readonly install?: (ctx: ContextContainer) => Promise<void>;
  readonly orderedSkillIds?: readonly string[];
  readonly sandboxProvider?: string;
}

export function createSkillFileSync(
  resolvers: readonly ResolvedDynamicDefinition<"skill">[],
): (ctx: ContextContainer) => Promise<void> {
  const orderedIds = resolvers.map(skillId);
  return (ctx) => syncDynamicSkillFiles(ctx, orderedIds);
}

export function skillLayer(
  resolver: ResolvedDynamicDefinition<"skill">,
  options?: DynamicSkillLayerOptions,
): HarnessLayer {
  const id = skillId(resolver);
  const evaluate = authoredEvaluate(resolver.evaluate);
  const install =
    options?.install ??
    (options?.orderedSkillIds !== undefined
      ? (ctx: ContextContainer) => syncDynamicSkillFiles(ctx, options.orderedSkillIds)
      : syncDynamicSkillFiles);
  return dynamicLayer(
    { id, install, label: resolver.logicalPath },
    async (evaluation) => {
      const skills = namedEntries(resolver, await evaluate(evaluation), SKILLS).map(
        ({ entry, name }) => normalizeSkillPackage({ ...(entry as SkillPackageDefinition), name }),
      );
      if (skills.length === 0) return null;
      const withFiles = skills.filter((skill) => skill.files.length > 1);
      return {
        value: parseJsonValue(skills.map(toDurableSkill)),
        ...(withFiles.length > 0 && { live: withFiles }),
      };
    },
    {
      tools: (lower, kept, run) => {
        const skillRoot =
          options !== undefined &&
          "sandboxProvider" in options &&
          options.sandboxProvider !== "default"
            ? modelSkillRootForProvider(options.sandboxProvider)
            : modelSkillRootOf(run.container);
        const hasSandbox = run.container.get(SandboxKey) !== undefined;
        const own = (kept?.value ?? null) as readonly DurableDynamicSkillMetadata[] | null;
        const added = new Map(
          (own ?? []).map((skill) => [
            skill.name,
            toCatalogDynamicSkill(skill, id, hasSandbox, skillRoot),
          ]),
        );
        return { ...lower, skills: mergeSkills(lower.skills, added) };
      },
    },
  );
}

function ownedSkills(
  ctx: Pick<ContextReader, "get">,
  orderedSkillIds?: readonly string[],
): {
  readonly id: string;
  readonly live?: unknown;
  readonly skills: DurableDynamicSkillMetadata[];
}[] {
  const owners = new Set<string>();
  const allSlots = slotsOf(ctx, "skill");
  const ids = orderedSkillIds;
  const ordered =
    ids !== undefined
      ? (() => {
          const byId = new Map(allSlots.map((slot) => [slot.id, slot]));
          return ids.flatMap((id) => {
            const kept = byId.get(id);
            return kept === undefined ? [] : [kept];
          });
        })()
      : allSlots;
  return ordered.map(({ id, live, slot }) => ({
    id,
    live,
    skills: ((slot.value as readonly DurableDynamicSkillMetadata[] | null) ?? []).filter(
      (skill) => {
        if (owners.has(skill.name)) return false;
        owners.add(skill.name);
        return true;
      },
    ),
  }));
}

export async function syncDynamicSkillFiles(
  ctx: ContextContainer,
  orderedSkillIds?: readonly string[],
): Promise<void> {
  const access = ctx.get(SandboxKey);
  if (access === undefined) return;
  const kept = new Set<string>();
  const desired = new Map<string, string>();
  const packages = new Map<string, MaterializableSkillPackage>();
  for (const { live, skills } of ownedSkills(ctx, orderedSkillIds)) {
    const rendered = new Map(
      ((live as readonly MaterializableSkillPackage[] | undefined) ?? []).map((skill) => [
        skill.name,
        skill,
      ]),
    );
    for (const skill of skills) {
      kept.add(skill.name);
      if (skill.revision === undefined) continue;
      desired.set(skill.name, skill.revision);
      const files = rendered.get(skill.name)?.files;
      if (files === undefined) continue;
      packages.set(skill.name, {
        description: skill.description,
        files,
        content: skill.markdown,
        name: skill.name,
      });
    }
  }
  if (desired.size === 0 && Object.keys(ctx.get(DynamicSkillSandboxKey) ?? {}).length === 0) {
    return;
  }

  const runSync = async (
    open: () => Promise<Parameters<typeof removeSkillPackageFromSandbox>[0]["sandbox"]>,
    openedSandbox?: Parameters<typeof removeSkillPackageFromSandbox>[0]["sandbox"],
  ) => {
    const written = ctx.get(DynamicSkillSandboxKey) ?? {};
    const identity = sandboxIdentity(await access.captureState());
    const mark = (name: string) => `${identity}#${desired.get(name) ?? ""}`;
    const withdrawn = Object.keys(written).filter((name) => !kept.has(name));
    const stale = withdrawn.filter(
      (name) => identity !== null && written[name]?.startsWith(`${identity}#`) === true,
    );
    const pendingSet = new Set(
      [...desired.keys()].filter(
        (name) => packages.has(name) && (identity === null || written[name] !== mark(name)),
      ),
    );
    if (openedSandbox !== undefined && typeof openedSandbox.readTextFile === "function") {
      const markedNames = [...desired.keys()].filter(
        (name) => packages.has(name) && !pendingSet.has(name),
      );
      if (markedNames.length > 0) {
        const missing = await findMissingInstalledSkills(openedSandbox, markedNames);
        for (const name of missing) pendingSet.add(name);
      }
    }
    const pending = [...pendingSet];
    if (withdrawn.length === 0 && pending.length === 0) return;

    const next = { ...written };
    for (const name of withdrawn) if (!stale.includes(name)) delete next[name];
    if (stale.length === 0 && pending.length === 0) {
      ctx.set(DynamicSkillSandboxKey, next);
      return;
    }
    const sandbox = openedSandbox ?? (await open());
    const pendingSkills = pending
      .map((name) => packages.get(name))
      .filter((skill): skill is MaterializableSkillPackage => skill !== undefined);
    for (const { name } of pendingSkills) delete next[name];
    if (pendingSkills.length > 0) ctx.set(DynamicSkillSandboxKey, { ...next });
    const namesToRemove = [...stale, ...pendingSkills.map((skill) => skill.name)];
    await removeSkillPackages(namesToRemove, sandbox);
    for (const name of stale) delete next[name];
    if (pendingSkills.length > 0) {
      await writeSkillPackagesToSandbox({ sandbox, skills: pendingSkills });
      const current = sandboxIdentity(await access.captureState());
      if (current !== null) {
        for (const { name } of pendingSkills) next[name] = `${current}#${desired.get(name)}`;
      }
    }
    ctx.set(DynamicSkillSandboxKey, next);
  };

  if (access.ensurePrepared !== undefined) {
    access.ensurePrepared((sandbox) => runSync(async () => sandbox, sandbox));
  } else {
    access.prepare((open) => runSync(open));
  }
}

async function findMissingInstalledSkills(
  sandbox: Parameters<typeof removeSkillPackageFromSandbox>[0]["sandbox"],
  names: readonly string[],
): Promise<string[]> {
  const checks = await Promise.all(
    names.map(async (name) => {
      try {
        const path = await resolveSandboxSkillWritePath({
          name,
          relativePath: "SKILL.md",
          sandbox,
        });
        const head = await sandbox.readTextFile({ endLine: 1, path, startLine: 1 });
        return head === null ? name : undefined;
      } catch {
        return name;
      }
    }),
  );
  return checks.filter((name): name is string => name !== undefined);
}

const SKILL_REMOVAL_CONCURRENCY = 8;

async function removeSkillPackages(
  names: readonly string[],
  sandbox: Parameters<typeof removeSkillPackageFromSandbox>[0]["sandbox"],
): Promise<void> {
  let firstError: unknown;
  let hasError = false;
  for (let i = 0; i < names.length; i += SKILL_REMOVAL_CONCURRENCY) {
    const results = await Promise.allSettled(
      names
        .slice(i, i + SKILL_REMOVAL_CONCURRENCY)
        .map((name) => removeSkillPackageFromSandbox({ name, sandbox })),
    );
    for (const result of results) {
      if (result.status === "rejected" && !hasError) {
        firstError = result.reason;
        hasError = true;
      }
    }
    if (hasError) break;
  }
  if (hasError) throw firstError;
}

function skillId(resolver: ResolvedDynamicDefinition<"skill">): string {
  return `skill:${resolver.extensionNamespace ?? ""}:${resolver.slug}`;
}

const SKILLS: EntryKind = {
  is: isBrandedSkillEntry,
  made: "defineSkill()",
  noun: "skill",
  pattern: SKILL_NAME_PATTERN,
  qualifiedPattern: SKILL_NAME_PATTERN,
  rule: SKILL_NAME_RULE,
};

function toDurableSkill(skill: MaterializableSkillPackage): DurableDynamicSkillMetadata {
  const durable: {
    -readonly [K in keyof DurableDynamicSkillMetadata]: DurableDynamicSkillMetadata[K];
  } = { markdown: skill.content, description: skill.description, name: skill.name };
  if (skill.deferred === true) durable.deferred = true;
  if (skill.files.length > 1) durable.revision = skillPackageRevision(skill);
  return durable;
}

function sandboxIdentity(state: SandboxState): string | null {
  return state.session === null ? null : JSON.stringify(state.session);
}
