import type { CompiledAgentManifest } from "#compiler/manifest.js";
import {
  comparePaths,
  createCompiledSkillFileSource,
  readSkillFile,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { isInvocableCompiledTool } from "#channel/tool-eligibility.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#runtime/cache-key.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { getActiveRuntimeSession } from "#runtime/sessions/runtime-session.js";
import type { JsonObject } from "#shared/json.js";

/** One compiled tool a caller can invoke outside a turn. */
export interface AgentToolDescription {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly outputSchema?: JsonObject;
  /** The tool declares an approval policy. */
  readonly approval: boolean;
}

/** One file of a skill, as `listSkillFiles` returns it. */
export interface AgentSkillFileDescription {
  /** `/`-separated path under the skill root, e.g. `references/api.md`. */
  readonly path: string;
  /** Size in bytes. */
  readonly size: number;
}

/** One compiled skill. */
export interface AgentSkillDescription {
  readonly name: string;
  readonly description: string;
}

/** Caller-facing view of an agent: name, description, invocable tools, and compiled skills. */
export interface AgentDescription {
  readonly name: string;
  readonly description?: string;
  readonly tools: readonly AgentToolDescription[];
  readonly skills: readonly AgentSkillDescription[];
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
  const agent = loadCompiledManifest({ compiledArtifactsSource }).then(
    (manifest): DescribedAgent => ({
      description: describeCompiledAgent(manifest),
      files: createCompiledSkillFileSource({
        compiledArtifactsSource,
        workspaceResourceRoot: manifest.workspaceResourceRoot,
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

export function createAgentDescriptionRouteArgs(
  resolveCompiledArtifactsSource: () => RuntimeCompiledArtifactsSource,
): {
  readonly args: {
    describe(): Promise<AgentDescription>;
    listSkillFiles(skill: string): Promise<readonly AgentSkillFileDescription[]>;
    readSkill(skill: string, path?: string): Promise<Uint8Array>;
  };
  readonly skillFiles: SkillFileSource;
} {
  const load = () => loadDescribedAgent(resolveCompiledArtifactsSource());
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

export function describeCompiledAgent(manifest: CompiledAgentManifest): AgentDescription {
  const tools = manifest.tools
    .filter((tool) => isInvocableCompiledTool(manifest, tool))
    .sort((a, b) => comparePaths(a.name, b.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema ?? {},
      approval: tool.requiresApproval,
      ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
    }));
  const skills = [...manifest.skills]
    .sort((a, b) => comparePaths(a.name, b.name))
    .map(({ name, description }) => ({ name, description }));
  return {
    name: manifest.config.name,
    tools,
    skills,
    ...(manifest.config.description !== undefined && { description: manifest.config.description }),
  };
}
