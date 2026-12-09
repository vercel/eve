import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { AgentSourceOwner } from "#compiler/source-graph.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import {
  DynamicSkillSandboxKey,
  SandboxKey,
  SessionIdKey,
  type DurableDynamicSkillMetadata,
} from "#context/keys.js";
import { runInternalCommand } from "#sandbox/runtime/internal-shell.js";
import { formatAvailableSkillsSection, skillFilePath } from "#execution/skills/instructions.js";
import { announcementDigest } from "#harness/announcements.js";
import { owningSandboxDefinition } from "#runtime/sandbox/registry.js";
import { compiledBundleOf } from "#runtime/sessions/session-agent-key.js";
import { declared, type ResolvedDynamicDefinition } from "#runtime/types.js";
import type { SandboxAccess, SandboxState } from "#sandbox/state.js";
import { SKILL_NAME_PATTERN, SKILL_NAME_RULE } from "#shared/grammar.js";
import { parseJsonValue } from "#shared/json.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";
import { isBrandedSkillEntry, type SkillPackageDefinition } from "#shared/skill-definition.js";
import {
  type MaterializableSkillPackage,
  normalizeSkillPackage,
  removeSkillPackageFromSandbox,
  skillPackageRevision,
  stripSkillFrontmatter,
  writeSkillPackagesToSandbox,
} from "#shared/skill-package.js";
import {
  MODEL_HOST_SKILL_ROOT,
  MODEL_SKILL_ROOT,
  resolveSandboxSkillManifestPath,
  resolveSandboxSkillRoot,
} from "#shared/skill-paths.js";
import {
  authoredEvaluate,
  dynamicSlotLayer,
  mergeSkills,
  slotsOf,
  slotValueOf,
} from "./cached-slot.js";
import { section, SECTION_ORDER, type HarnessLayer, type Section } from "./harness/stack.js";
import { namedEntries, type EntryKind } from "./named.js";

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
    const lower = await run.tools();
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
    : section("eve.skills", listed, { order: SECTION_ORDER.skills });
}

export function skillLayer(resolver: ResolvedDynamicDefinition<"skill">): HarnessLayer {
  const id = skillId(resolver);
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicSlotLayer(
    { id, install: syncDynamicSkillFiles, label: resolver.logicalPath },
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
        const skillRoot = modelSkillRootOf(run.container);
        const own = slotValueOf<readonly DurableDynamicSkillMetadata[] | null>(kept?.value ?? null);
        const added = new Map(
          (own ?? []).map((skill) => [
            skill.name,
            {
              deferred: skill.deferred === true,
              description: skill.description,
              markdown: stripSkillFrontmatter(skill.markdown),
              name: skill.name,
              path: skill.revision === undefined ? undefined : skillFilePath(skill.name, skillRoot),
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
  if (bundle === undefined) return [];
  const owners = new Set<string>();
  const slots = new Map(slotsOf(ctx, "skill").map((slot) => [slot.id, slot]));
  return declared(bundle.resolvedAgent, "skill").flatMap((resolver) => {
    const kept = slots.get(skillId(resolver));
    if (kept === undefined) return [];
    const { id, live, slot } = kept;
    return [
      {
        id,
        live,
        skills: (
          slotValueOf<readonly DurableDynamicSkillMetadata[] | null>(slot.value) ?? []
        ).filter((skill) => {
          if (owners.has(skill.name)) return false;
          owners.add(skill.name);
          return true;
        }),
      },
    ];
  });
}

const DYNAMIC_SKILLS_OPEN_CHECK_KEY = "eve.dynamic-skills";
const MAX_SKILL_MANIFEST_BYTES = 1024 * 1024;

export async function syncDynamicSkillFiles(ctx: ContextContainer): Promise<void> {
  const access = ctx.get(SandboxKey);
  if (access === undefined) return;
  const sessionId = ctx.require(SessionIdKey);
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
  if (desired.size === 0) {
    access.onOpen?.(DYNAMIC_SKILLS_OPEN_CHECK_KEY, undefined);
    if (Object.keys(ctx.get(DynamicSkillSandboxKey) ?? {}).length === 0) return;
  } else {
    access.onOpen?.(DYNAMIC_SKILLS_OPEN_CHECK_KEY, async (sandbox) => {
      await applyDynamicSkillFiles({
        access,
        ctx,
        desired,
        packages,
        pending: await driftedSkillPackages(sandbox, [...packages.values()]),
        sandbox,
        sessionId,
        stale: [],
        written: ctx.get(DynamicSkillSandboxKey) ?? {},
      });
    });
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
    await applyDynamicSkillFiles({
      access,
      ctx,
      desired,
      packages,
      pending,
      sandbox: await open(),
      sessionId,
      stale,
      written: next,
    });
  });
}

async function applyDynamicSkillFiles(input: {
  readonly access: SandboxAccess;
  readonly ctx: ContextContainer;
  readonly desired: ReadonlyMap<string, string>;
  readonly packages: ReadonlyMap<string, MaterializableSkillPackage>;
  readonly pending: readonly string[];
  readonly sandbox: SandboxSession;
  readonly sessionId: string;
  readonly stale: readonly string[];
  readonly written: Readonly<Record<string, string>>;
}): Promise<void> {
  const { access, ctx, desired, packages, pending, sandbox, sessionId, stale, written } = input;
  const manifestPath = await resolveSandboxSkillManifestPath({ sandbox, sessionId });
  const existingManifest = await readSkillManifest(sandbox, manifestPath);
  const manifest: Record<string, string> = { ...existingManifest };
  const next: Record<string, string> = { ...written };
  const removable = stale.filter((name) => existingManifest === null || name in manifest);
  let manifestChanged = false;
  let nextChanged = stale.length > 0;
  for (const name of stale) {
    if (name in manifest) {
      delete manifest[name];
      manifestChanged = true;
    }
    delete next[name];
  }

  const pendingSet = new Set(pending);
  const toInstall = [...desired.keys()]
    .filter((name) => pendingSet.has(name) || manifest[name] !== desired.get(name))
    .map((name) => packages.get(name))
    .filter((skill): skill is MaterializableSkillPackage => skill !== undefined);
  for (const { name } of toInstall) delete next[name];
  if (toInstall.length > 0) ctx.set(DynamicSkillSandboxKey, { ...next });
  await removeSkillPackages([...removable, ...toInstall.map((skill) => skill.name)], sandbox);
  if (toInstall.length > 0) {
    await writeSkillPackagesToSandbox({ sandbox, skills: toInstall });
    for (const { name } of toInstall) {
      const revision = desired.get(name);
      if (revision !== undefined) manifest[name] = revision;
    }
  }

  if (manifestChanged || toInstall.length > 0) {
    await sandbox.writeTextFile({ content: `${JSON.stringify(manifest)}\n`, path: manifestPath });
  }

  const current = sandboxIdentity(await access.captureState());
  for (const [name, revision] of desired) {
    if (manifest[name] !== revision) continue;
    if (current === null) continue;
    const expected = `${current}#${revision}`;
    if (next[name] !== expected) {
      next[name] = expected;
      nextChanged = true;
    }
  }
  if (nextChanged || toInstall.length > 0) ctx.set(DynamicSkillSandboxKey, next);
}

async function driftedSkillPackages(
  sandbox: SandboxSession,
  skills: readonly MaterializableSkillPackage[],
): Promise<string[]> {
  if (skills.length === 0) return [];
  const expected = new Map(
    skills.map((skill) => [
      skill.name,
      new Map(
        skill.files.map((file) => [
          `${skill.name}/${file.relativePath}`,
          createHash("sha256").update(file.content).digest("hex"),
        ]),
      ),
    ]),
  );
  let limit = 1;
  for (const files of expected.values()) {
    for (const path of files.keys()) limit += 64 + 2 + Buffer.byteLength(path) + 1;
  }
  const root = await resolveSandboxSkillRoot({ sandbox });
  const result = await runInternalCommand(sandbox, {
    command: `cd ${shellQuote(root)} && find ${skills.map((skill) => shellQuote(skill.name)).join(" ")} -type f -exec sh -c 'sha256sum "$@" 2>/dev/null || shasum -a 256 "$@" 2>/dev/null' _ {} + 2>/dev/null | head -c ${limit}`,
    maxOutputBytes: limit,
    readOnly: true,
  });
  const installed = new Map<string, Map<string, string>>();
  for (const line of result.stdout.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match === null) continue;
    const [, digest = "", path = ""] = match;
    const name = path.slice(0, path.indexOf("/"));
    let files = installed.get(name);
    if (files === undefined) {
      files = new Map();
      installed.set(name, files);
    }
    files.set(path, digest);
  }
  return [...expected].flatMap(([name, files]) => {
    const found = installed.get(name);
    const same =
      found?.size === files.size &&
      [...files].every(([path, digest]) => found.get(path) === digest);
    return same ? [] : [name];
  });
}

async function readSkillManifest(
  sandbox: SandboxSession,
  path: string,
): Promise<Record<string, string> | null> {
  const quoted = shellQuote(path);
  const result = await runInternalCommand(sandbox, {
    command: `test -f ${quoted} && head -c ${MAX_SKILL_MANIFEST_BYTES + 1} ${quoted}`,
    maxOutputBytes: MAX_SKILL_MANIFEST_BYTES + 1,
    readOnly: true,
  });
  if (result.exitCode !== 0 || Buffer.byteLength(result.stdout) > MAX_SKILL_MANIFEST_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") entries[key] = value;
  }
  return entries;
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
