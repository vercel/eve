import {
  comparePaths,
  createCompiledSkillFileSource,
  readSkillFile,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import type { WorkspaceResourceRoot } from "#compiler/types.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  resolveRuntimeCompiledArtifactsVersionedCacheKey,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/blueprint.js";
import { normalizeSkillPackage } from "#sandbox/skill-package.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { JsonObject } from "#shared/json.js";
import type { ToolAnnotations } from "#tools/definition.js";
import { isFrameworkTool } from "#tools/provided/framework-tool.js";
import {
  serializeInputSchema,
  serializeOutputSchema,
  toInputSchema,
  toOutputSchema,
} from "#tools/schema.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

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
  const version = await resolveRuntimeCompiledArtifactsVersionedCacheKey(
    compiledArtifactsSource,
    "direct",
  );
  const cached = session.describedAgents.get(sourceKey);
  if (cached?.version === version) return await cached.agent;
  const agent = resolveSessionAgentFromSource({ compiledArtifactsSource, origin: "direct" }).then(
    (resolved): DescribedAgent => {
      const config = resolved.config!;
      const resourceRoot = resolved.hostMetadata?.nodes[ROOT_COMPILED_AGENT_NODE_ID]
        ?.workspaceResourceRoot ?? { logicalPath: "", rootEntries: [] };
      const files =
        resourceRoot.contentHash !== undefined
          ? createCompiledSkillFileSource({
              compiledArtifactsSource,
              workspaceResourceRoot: resourceRoot,
            })
          : createConfigSkillFileSource(config);
      return {
        description: describeAgentConfig(config, resolved.name ?? resolved.id),
        files,
      };
    },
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

function extractSkillSources(config: RuntimeAgentDefinition): NamedSkillDefinition[] {
  const flat = flattenAgentConfigExtensions(config);
  const out: NamedSkillDefinition[] = [];
  for (const [key, entry] of Object.entries(flat.skills ?? {})) {
    if (isDynamicSentinel(entry) || typeof entry !== "object" || entry === null) continue;
    const rec = entry as {
      readonly content?: string;
      readonly description?: string;
      readonly files?: Readonly<Record<string, Uint8Array | string>>;
      readonly license?: string;
      readonly metadata?: Readonly<Record<string, string>>;
      readonly name?: string;
    };
    if (typeof rec.description !== "string") continue;
    out.push({
      content: typeof rec.content === "string" ? rec.content : "",
      description: rec.description,
      ...(rec.files !== undefined && { files: rec.files }),
      ...(rec.license !== undefined && { license: rec.license }),
      ...(rec.metadata !== undefined && { metadata: rec.metadata }),
      name: typeof rec.name === "string" ? rec.name : key,
    });
  }
  return out;
}

function createConfigSkillFileSource(config: RuntimeAgentDefinition): SkillFileSource {
  const packages = new Map(
    extractSkillSources(config).map((skill) => [skill.name, normalizeSkillPackage(skill)] as const),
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
    readonly config: RuntimeAgentDefinition;
    readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
    readonly fallbackName?: string;
    readonly workspaceResourceRoot?: WorkspaceResourceRoot;
  },
): { readonly args: AgentDescriptionRouteArgs; readonly skillFiles: SkillFileSource } {
  return createDescribedAgentRouteArgs(async () => {
    const { compiledArtifactsSource, config, fallbackName, workspaceResourceRoot } = resolveAgent();
    const files =
      compiledArtifactsSource?.kind === "memory" && workspaceResourceRoot?.contentHash !== undefined
        ? createCompiledSkillFileSource({
            compiledArtifactsSource,
            workspaceResourceRoot,
          })
        : createConfigSkillFileSource(config);
    return {
      description: describeAgentConfig(config, fallbackName),
      files,
    };
  });
}

export function describeAgentConfig(
  rawConfig: RuntimeAgentDefinition,
  fallbackName?: string,
): AgentDescription {
  const config = flattenAgentConfigExtensions(rawConfig);
  const tools: AgentToolDescription[] = [];
  for (const [name, entry] of Object.entries(config.tools ?? {})) {
    if (
      isDynamicSentinel(entry) ||
      typeof entry !== "object" ||
      entry === null ||
      isFrameworkTool(entry) ||
      isWorkflowToolDefinition(entry)
    ) {
      continue;
    }
    const rec = entry as {
      readonly annotations?: ToolAnnotations;
      readonly approval?: unknown;
      readonly description?: string;
      readonly execute?: unknown;
      readonly inputSchema?: unknown;
      readonly outputSchema?: unknown;
      readonly title?: string;
    };
    if (typeof rec.execute !== "function" || typeof rec.description !== "string") continue;
    const outputSchema = serializeOutputSchema(toOutputSchema(rec.outputSchema as never));
    tools.push({
      ...(rec.annotations !== undefined && {
        annotations: Object.freeze({ ...rec.annotations }),
      }),
      approval: rec.approval !== undefined,
      description: rec.description,
      inputSchema: serializeInputSchema(toInputSchema((rec.inputSchema ?? null) as never)) ?? {},
      name,
      ...(outputSchema !== undefined && { outputSchema }),
      ...(rec.title !== undefined && { title: rec.title }),
    });
  }
  tools.sort((left, right) => comparePaths(left.name, right.name));
  const skills = extractSkillSources(config)
    .sort((left, right) => comparePaths(left.name, right.name))
    .map(({ name, description }) => ({ name, description }));
  return {
    ...(config.description !== undefined && { description: config.description }),
    name: config.name ?? fallbackName ?? "eve",
    skills,
    tools,
  };
}
