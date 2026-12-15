import type { AgentSourceOwner } from "#shared/agent-source.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import {
  DynamicSkillSandboxKey,
  SandboxKey,
  type DurableDynamicSkillMetadata,
} from "#context/keys.js";
import { formatAvailableSkillsSection, skillFilePath } from "#execution/skills/instructions.js";
import { announcementDigest } from "#harness/announcements.js";
import { owningSandboxDefinition } from "#runtime/sandbox/registry.js";
import { compiledBundleOf } from "#runtime/sessions/session-agent-key.js";
import { declared, type ResolvedDynamicDefinition } from "#runtime/types.js";
import type { SandboxState } from "#sandbox/state.js";
import { SKILL_NAME_PATTERN, SKILL_NAME_RULE } from "#shared/grammar.js";
import { parseJsonValue } from "#shared/json.js";
import { isBrandedSkillEntry, type SkillPackageDefinition } from "#shared/skill-definition.js";
import {
  type MaterializableSkillPackage,
  normalizeSkillPackage,
  removeSkillPackageFromSandbox,
  skillPackageRevision,
  stripSkillFrontmatter,
  writeSkillPackagesToSandbox,
} from "#sandbox/skill-package.js";
import { MODEL_HOST_SKILL_ROOT, MODEL_SKILL_ROOT } from "#sandbox/skill-paths.js";
import {
  authoredEvaluate,
  dynamicSlotLayer,
  mergeSkills,
  slotsOf,
  slotValueOf,
} from "#definitions/cached-slot.js";
import {
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type Section,
} from "#definitions/harness/stack.js";
import { namedEntries, type EntryKind } from "#definitions/named.js";

export function owningSandboxProviderOf(container: Pick<ContextReader, "get">): string | undefined {
  const bundle = compiledBundleOf(container);
  if (bundle === undefined) return undefined;
  const registered = bundle.graph?.root?.sandboxRegistry?.sandbox;
  const sandbox =
    registered != null ? owningSandboxDefinition(registered) : bundle.resolvedAgent?.sandbox;
  return sandbox?.kind === "independent" ? sandbox.environment.provider : undefined;
}

export function modelSkillRootOf(container: Pick<ContextReader, "get">): string {
  return owningSandboxProviderOf(container) === "host" ? MODEL_HOST_SKILL_ROOT : MODEL_SKILL_ROOT;
}

export const skillsLayer: HarnessLayer = {
  id: "eve.skills",
  label: "the agent's skills",
  resolveSystem: async (run, below) => {
    const existing = await below();
    const bundle = compiledBundleOf(run.container);
    const own = bundle?.resolvedAgent.skills ?? [];
    const skillRoot = modelSkillRootOf(run.container);
    const lower = run.tools;
    const listed = skillsSection(
      own.map((skill) => lower.skills.get(skill.name) ?? skill),
      skillRoot,
    );
    return listed === undefined ? existing : [...existing, listed];
  },
  resolveTools: async (run, below) => {
    const lower = await below();
    const bundle = compiledBundleOf(run.container);
    const own = bundle?.resolvedAgent.skills ?? [];
    const nodeId = bundle?.nodeId ?? null;
    const skillRoot = modelSkillRootOf(run.container);
    const added = new Map(
      own.map((skill) => [
        skill.name,
        {
          deferred: skill.deferred === true,
          description: skill.description,
          markdown: skill.content,
          name: skill.name,
          path: skillFilePath(skill.name, skillRoot),
          provenance:
            skill.owner === undefined
              ? undefined
              : {
                  identity: skill.sourceId,
                  revision: announcementDigest("skill", skill.content),
                  scope: staticSkillScope(skill.owner, nodeId),
                },
        },
      ]),
    );
    return { ...lower, skills: mergeSkills(lower.skills, added) };
  },
};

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

function skillsSection(
  skills: readonly {
    readonly name: string;
    readonly description: string;
    readonly deferred?: boolean;
  }[],
  skillRoot: string,
): Section | undefined {
  const listed = formatAvailableSkillsSection(
    skills
      .filter((skill) => skill.deferred !== true)
      .map(({ description, name }) => ({ description, name })),
    { skillRoot },
  );
  return listed === null
    ? undefined
    : section("eve.skills", listed, { order: SECTION_ORDER.skills, staticPrefix: true });
}

export function skillLayer(resolver: ResolvedDynamicDefinition<"skill">): HarnessLayer {
  const id = skillId(resolver);
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicSlotLayer(
    {
      id,
      install: syncDynamicSkillFiles,
      label: resolver.logicalPath,
      ...(resolver.lifetime !== undefined && { lifetime: resolver.lifetime }),
    },
    (evaluation) => evaluate(evaluation),
    {
      finalize: (raw) => {
        const skills = namedEntries(resolver, raw, SKILLS).map(({ entry, name }) =>
          normalizeSkillPackage({ ...(entry as SkillPackageDefinition), name }),
        );
        if (skills.length === 0) return null;
        const withFiles = skills.filter((skill) => skill.files.length > 1);
        return {
          value: parseJsonValue(skills.map(toDurableSkill)),
          ...(withFiles.length > 0 && { live: withFiles }),
        };
      },
      tools: (lower, kept, run) => {
        const skillRoot = modelSkillRootOf(run.container);
        const hasSandbox = run.container.get(SandboxKey) !== undefined;
        const own = slotValueOf<readonly DurableDynamicSkillMetadata[] | null>(kept?.value ?? null);
        const added = new Map(
          (own ?? []).map((skill) => [
            skill.name,
            {
              deferred: skill.deferred === true,
              description: skill.description,
              markdown: stripSkillFrontmatter(skill.markdown),
              name: skill.name,
              path:
                hasSandbox && skill.revision !== undefined
                  ? skillFilePath(skill.name, skillRoot)
                  : undefined,
              source: id,
            },
          ]),
        );
        return { ...lower, skills: mergeSkills(lower.skills, added) };
      },
    },
  );
}

function ownedSkills(ctx: Pick<ContextReader, "get">): {
  readonly id: string;
  readonly live?: unknown;
  readonly skills: DurableDynamicSkillMetadata[];
}[] {
  const bundle = compiledBundleOf(ctx);
  const owners = new Set<string>();
  const allSlots = slotsOf(ctx, "skill");
  const ordered =
    bundle !== undefined
      ? (() => {
          const byId = new Map(allSlots.map((slot) => [slot.id, slot]));
          return declared(bundle.resolvedAgent, "skill").flatMap((resolver) => {
            const kept = byId.get(skillId(resolver));
            return kept === undefined ? [] : [kept];
          });
        })()
      : allSlots;
  return ordered.map(({ id, live, slot }) => ({
    id,
    live,
    skills: (slotValueOf<readonly DurableDynamicSkillMetadata[] | null>(slot.value) ?? []).filter(
      (skill) => {
        if (owners.has(skill.name)) return false;
        owners.add(skill.name);
        return true;
      },
    ),
  }));
}

export async function syncDynamicSkillFiles(ctx: ContextContainer): Promise<void> {
  const access = ctx.get(SandboxKey);
  if (access === undefined) return;
  const kept = new Set<string>();
  const desired = new Map<string, string>();
  const packages = new Map<string, MaterializableSkillPackage>();
  for (const { live, skills } of ownedSkills(ctx)) {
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

  access.prepare(async (open) => {
    const written = ctx.get(DynamicSkillSandboxKey) ?? {};
    const identity = sandboxIdentity(await access.captureState());
    const mark = (name: string) => `${identity}#${desired.get(name) ?? ""}`;
    const withdrawn = Object.keys(written).filter((name) => !kept.has(name));
    const stale = withdrawn.filter(
      (name) => identity !== null && written[name]?.startsWith(`${identity}#`) === true,
    );
    const pending = [...desired.keys()].filter(
      (name) => packages.has(name) && (identity === null || written[name] !== mark(name)),
    );
    if (withdrawn.length === 0 && pending.length === 0) return;

    const next = { ...written };
    for (const name of withdrawn) if (!stale.includes(name)) delete next[name];
    if (stale.length === 0 && pending.length === 0) {
      ctx.set(DynamicSkillSandboxKey, next);
      return;
    }
    const sandbox = await open();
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
  });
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
