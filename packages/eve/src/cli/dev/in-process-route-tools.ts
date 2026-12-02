import { join } from "node:path";

import { withAgentApprovalOnEntries } from "#approval/agent.js";
import { describeCompiledAgent, type AgentDescription } from "#channel/agent-description.js";
import type { InvokeToolFn, InvokeToolOptions, InvokeToolResult } from "#channel/invoke-tool.js";
import {
  createDiskSkillFileSource,
  readSkillFile,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { resolveAgentApproval } from "#execution/effective-agent-config.js";
import { invokeTool as invokeCompiledTool } from "#execution/invoke-tool.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface InProcessRouteToolHandlers {
  readonly describe: () => Promise<AgentDescription>;
  readonly invokeTool: InvokeToolFn;
  readonly listSkillFiles: (skill: string) => Promise<readonly { path: string; size: number }[]>;
  readonly readSkill: (skill: string, path?: string) => Promise<Uint8Array>;
  readonly skillFiles?: SkillFileSource;
}

export function createInProcessRouteTools(input: {
  readonly agentRoot?: string;
  readonly callbackBaseUrl?: string;
  readonly getAgent: () => SessionAgent;
}): InProcessRouteToolHandlers {
  const skillFiles =
    input.agentRoot === undefined
      ? undefined
      : createDiskSkillFileSource(join(input.agentRoot, "skills"));

  async function describe(): Promise<AgentDescription> {
    const compiled = input.getAgent().compiled;
    if (compiled === undefined) {
      throw new Error("Compiled agent bundle is required for route tool description.");
    }
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: compiled.compiledArtifactsSource,
    });
    return describeCompiledAgent(manifest);
  }

  async function assertSkill(skill: string): Promise<void> {
    const desc = await describe();
    if (!desc.skills.some((entry) => entry.name === skill)) {
      throw new SkillReadError("unknown-skill", `Unknown skill "${skill}".`);
    }
  }

  async function invokeTool(
    name: string,
    toolInput: unknown,
    options: InvokeToolOptions,
  ): Promise<InvokeToolResult> {
    const currentAgent = input.getAgent();
    const bundle = currentAgent.compiled;
    if (bundle === undefined) {
      throw new Error("Compiled agent bundle is required for direct tool invocation.");
    }
    await currentAgent.sandbox();
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: bundle.compiledArtifactsSource,
    });
    const node = bundle.graph.root;
    const tools = withAgentApprovalOnEntries(
      createNodeHarnessTools({ node }),
      resolveAgentApproval(bundle),
    );
    return await invokeCompiledTool(
      {
        agentName: currentAgent.name ?? currentAgent.id,
        bundle,
        callbackBaseUrl:
          input.callbackBaseUrl ?? process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000",
        compiledArtifactsSource: bundle.compiledArtifactsSource,
        manifest,
        nodeId: node.nodeId,
        sandboxRegistry: node.sandboxRegistry,
        tools,
      },
      name,
      toolInput,
      options,
    );
  }

  return {
    describe,
    invokeTool,
    skillFiles,
    async listSkillFiles(skill) {
      await assertSkill(skill);
      if (skillFiles === undefined) return [];
      return [...(await skillFiles.listFiles(skill))];
    },
    async readSkill(skill, path) {
      await assertSkill(skill);
      if (skillFiles === undefined) {
        throw new SkillReadError("unavailable", `Skill files for "${skill}" are unavailable.`);
      }
      return await readSkillFile({ path, skill, source: skillFiles });
    },
  };
}
