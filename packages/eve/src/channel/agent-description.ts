import {
  comparePaths,
  createCompiledSkillFileSource,
  readSkillFile,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#compiler/resolve/cache-key.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";
import type { ResolvedAgent } from "#compiler/types.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeSkillPackage } from "#sandbox/skill-package.js";
import type { ToolAnnotations } from "#tools/definition.js";
import { serializeInputSchema, serializeOutputSchema } from "#tools/schema.js";

/** One compiled tool a caller can invoke outside a turn. */
export interface AgentToolDescription {
  readonly name: string;
  /** Authored display name, when provided. */
  readonly title?: string;
  readonly description: string;
  /** Authored MCP hints, independent of approval policy. */
  readonly annotations?: ToolAnnotations;
  readonly inputSchema: JsonObject;
  readonly outputSchema?: JsonObject;
  /** The tool declares an approval policy. */
  readonly approval: boolean;
}

/** One file of a skill, as `listSkillFiles` returns it. `readSkill` rejects files over 512 KiB. */
export interface AgentSkillFileDescription {
  /** `/`-separated path under the skill root, e.g. `references/api.md`. */
  readonly path: string;
  /** Size in bytes. */
  readonly size: number;
}

/** One compiled skill. `listSkillFiles` enumerates its files. */
export interface AgentSkillDescription {
  readonly name: string;
  readonly description: string;
}

/**
 * The caller-facing view of an agent: its name, description, the compiled
 * tools `invokeTool` can run, and its compiled skills, each sorted by name.
 * Unlike `GET /eve/v1/info`, it carries no paths, config, diagnostics, or
 * other inspection detail, so channels can publish it as is. Tools and
 * skills added by dynamic resolvers and subagents are not listed.
 */
export interface AgentDescription {
  readonly name: string;
  readonly description?: string;
  readonly tools: readonly AgentToolDescription[];
  readonly skills: readonly AgentSkillDescription[];
}

export interface AgentDescriptionRouteArgs {
  describe(): Promise<AgentDescription>;
  listSkillFiles(skill: string): Promise<readonly AgentSkillFileDescription[]>;
  readSkill(skill: string, path?: string): Promise<Uint8Array>;
}

export interface DescribedAgent {
  readonly description: AgentDescription;
  readonly files: SkillFileSource;
}

export async function loadDescribedAgent(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<DescribedAgent> {
  const session = getActiveRuntimeSession();
  const sourceKey = getRuntimeCompiledArtifactsCacheKey(compiledArtifactsSource);
  const version = await resolveRuntimeCompiledArtifactsVersionedCacheKey(compiledArtifactsSource);
  const cached = session.describedAgents.get(sourceKey);
  if (cached?.version === version) return await cached.agent;
  const agent = getCompiledRuntimeAgentBundle({ compiledArtifactsSource }).then(
    (bundle): DescribedAgent => ({
      description: describeResolvedAgent(bundle.resolvedAgent),
      files: createCompiledSkillFileSource({
        compiledArtifactsSource,
        workspaceResourceRoot: bundle.resolvedAgent.workspaceResourceRoot,
      }),
    }),
  );
  agent.catch(() => {
    if (session.describedAgents.get(sourceKey)?.agent === agent) {
      session.describedAgents.delete(sourceKey);
    }
  });
  session.describedAgents.set(sourceKey, { agent, version });
  return await agent;
}

function createDescribedAgentRouteArgs(load: () => Promise<DescribedAgent>): {
  readonly args: AgentDescriptionRouteArgs;
  readonly skillFiles: SkillFileSource;
} {
  const skillFiles: SkillFileSource = {
    listFiles: async (skill) => await (await load()).files.listFiles(skill),
    listDirectories: async (skill) => await (await load()).files.listDirectories(skill),
    readFile: async (skill, path) => await (await load()).files.readFile(skill, path),
  };
  const assertSkill = async (skill: string) => {
    const { description } = await load();
    if (!description.skills.some((entry) => entry.name === skill)) {
      throw new SkillReadError("unknown-skill", `Unknown skill "${skill}".`);
    }
  };
  return {
    args: {
      describe: async () => (await load()).description,
      async listSkillFiles(skill) {
        await assertSkill(skill);
        return await skillFiles.listFiles(skill);
      },
      async readSkill(skill, path) {
        await assertSkill(skill);
        return await readSkillFile({ path, skill, source: skillFiles });
      },
    },
    skillFiles,
  };
}

export function createAgentDescriptionRouteArgs(
  resolveCompiledArtifactsSource: () => RuntimeCompiledArtifactsSource,
): { readonly args: AgentDescriptionRouteArgs; readonly skillFiles: SkillFileSource } {
  return createDescribedAgentRouteArgs(() => loadDescribedAgent(resolveCompiledArtifactsSource()));
}

function createResolvedSkillFileSource(agent: ResolvedAgent): SkillFileSource {
  const packages = new Map(
    agent.skills.map((skill) => [skill.name, normalizeSkillPackage(skill)] as const),
  );
  return {
    async listFiles(skill) {
      const pkg = packages.get(skill);
      if (pkg === undefined) return [];
      return pkg.files.map((file) => ({
        path: file.relativePath,
        size: file.content.byteLength,
      }));
    },
    async listDirectories(skill) {
      const pkg = packages.get(skill);
      if (pkg === undefined) return [];
      const dirs = new Set<string>();
      for (const file of pkg.files) {
        const parts = file.relativePath.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      }
      return [...dirs].sort(comparePaths);
    },
    async readFile(skill, path) {
      const file = packages.get(skill)?.files.find((entry) => entry.relativePath === path);
      if (file === undefined) {
        throw new SkillReadError("unknown-file", `Skill "${skill}" has no file "${path}".`);
      }
      return new Uint8Array(file.content);
    },
  };
}

export function createResolvedAgentDescriptionRouteArgs(
  resolveAgent: () => {
    readonly agent: ResolvedAgent;
    readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
    readonly fallbackName?: string;
  },
): { readonly args: AgentDescriptionRouteArgs; readonly skillFiles: SkillFileSource } {
  return createDescribedAgentRouteArgs(async () => {
    const { agent, compiledArtifactsSource, fallbackName } = resolveAgent();
    const files =
      compiledArtifactsSource?.kind === "memory" &&
      agent.workspaceResourceRoot.contentHash !== undefined
        ? createCompiledSkillFileSource({
            compiledArtifactsSource,
            workspaceResourceRoot: agent.workspaceResourceRoot,
          })
        : createResolvedSkillFileSource(agent);
    return {
      description: describeResolvedAgent(agent, fallbackName),
      files,
    };
  });
}

export function describeResolvedAgent(
  agent: ResolvedAgent,
  fallbackName?: string,
): AgentDescription {
  const tools = agent.tools
    .filter(
      (tool) =>
        tool.execute !== undefined &&
        tool.behavior?.handling === undefined &&
        tool.owner.kind !== "framework",
    )
    .sort((left, right) => comparePaths(left.name, right.name))
    .map((tool): AgentToolDescription => {
      const description: { -readonly [K in keyof AgentToolDescription]: AgentToolDescription[K] } =
        {
          approval: tool.approval !== undefined,
          description: tool.description,
          inputSchema: serializeInputSchema(tool.inputSchema) ?? {},
          name: tool.name,
        };
      const outputSchema = serializeOutputSchema(tool.outputSchema);
      if (outputSchema !== undefined) description.outputSchema = outputSchema;
      if (tool.title !== undefined) description.title = tool.title;
      if (tool.annotations !== undefined) {
        description.annotations = Object.freeze({ ...tool.annotations });
      }
      return description;
    });
  const skills = [...agent.skills]
    .sort((left, right) => comparePaths(left.name, right.name))
    .map(({ name, description }) => ({ name, description }));
  const result: { -readonly [K in keyof AgentDescription]: AgentDescription[K] } = {
    name: agent.config?.name ?? fallbackName ?? "eve",
    skills,
    tools,
  };
  if (agent.config?.description !== undefined) {
    result.description = agent.config.description;
  }
  return result;
}
