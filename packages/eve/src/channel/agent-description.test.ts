import { describe, expect, it } from "vitest";

import {
  createAgentDescriptionRouteArgs,
  describeResolvedAgent,
  loadDescribedAgent,
} from "#channel/agent-description.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { withBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import {
  getActiveRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
} from "#execution/session/runtime-session.js";
import { defineTool, defineWorkflowTool, type ToolAnnotations } from "#public/tools/index.js";
import { toInputSchema, toOutputSchema } from "#tools/schema.js";

it("describes only the tools invokeTool can run, sorted by name", () => {
  const tool = (
    name: string,
    owner: { readonly kind: string; readonly feature?: string },
    extra: Record<string, unknown> = {},
  ) => ({
    description: `${name} description`,
    execute: async () => null,
    inputSchema: toInputSchema({ type: "object" }),
    name,
    owner,
    sourceId: `source:${name}`,
    ...extra,
  });
  const agent = {
    config: { description: "Runs the kennel.", name: "kennel" },
    skills: [
      { description: "Second.", files: [], name: "b" },
      { description: "First.", name: "a" },
    ],
    tools: [
      tool("lookup", { kind: "extension" }, { outputSchema: toOutputSchema({ type: "object" }) }),
      tool("deploy", { kind: "application" }, { approval: {} }),
      tool("web_fetch", { feature: "eve:defaults", kind: "framework" }),
      tool("plan", { kind: "application" }, { behavior: { handling: { kind: "workflow-tool" } } }),
      tool("remote", { kind: "application" }, { execute: undefined }),
    ],
  };

  expect(describeResolvedAgent(agent as never)).toEqual({
    description: "Runs the kennel.",
    name: "kennel",
    tools: [
      {
        approval: true,
        description: "deploy description",
        inputSchema: { type: "object" },
        name: "deploy",
      },
      {
        approval: false,
        description: "lookup description",
        inputSchema: { type: "object" },
        name: "lookup",
        outputSchema: { type: "object" },
      },
    ],
    skills: [
      { description: "First.", name: "a" },
      { description: "Second.", name: "b" },
    ],
  });
});

describe("loadDescribedAgent", () => {
  const source = createBundledRuntimeCompiledArtifactsSource();
  const compile = async (name: string, skills: readonly string[] = []) => {
    const { graph, hostMetadata } = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name,
      skills: skills.map((skill) => ({
        description: `About ${skill}.`,
        markdown: `# ${skill}\n`,
        name: skill,
      })),
    });
    return { graph, hostMetadata };
  };

  it("describes without touching skill files, and lists them only on request", async () => {
    const compiled = await compile("kennel", ["handbook"]);
    await withBundledCompiledArtifacts(compiled, async () => {
      const { args } = createAgentDescriptionRouteArgs(() => source);
      await expect(args.describe()).resolves.toMatchObject({
        name: "kennel",
        skills: [{ description: "About handbook.", name: "handbook" }],
      });
      await expect(args.listSkillFiles("handbook")).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(args.listSkillFiles("other")).rejects.toMatchObject({ code: "unknown-skill" });
      await expect(args.readSkill("other")).rejects.toMatchObject({ code: "unknown-skill" });
    });
  });

  it("describes authored MCP metadata without treating it as approval policy", async () => {
    const annotations: ToolAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    const { graph, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: {
        lookup: defineTool({
          title: "Look up an order",
          annotations,
          description: "Looks up one order.",
          inputSchema: { type: "object" },
          execute: () => null,
        }),
        workflow_lookup: defineWorkflowTool({
          title: "Workflow lookup",
          annotations,
          description: "Runs in a workflow.",
          inputSchema: { type: "object" },
          execute: async () => null,
        }),
      },
    });

    await withBundledCompiledArtifacts({ graph, hostMetadata }, async () => {
      const { args } = createAgentDescriptionRouteArgs(() => source);
      const described = await args.describe();
      expect(described).toMatchObject({
        tools: [
          {
            approval: false,
            annotations,
            name: "lookup",
            title: "Look up an order",
          },
        ],
      });
      expect(Object.isFrozen(described.tools[0]!.annotations)).toBe(true);
    });

    const arrayCompiled = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: [
        {
          annotations,
          description: "Looks up one order.",
          name: "lookup",
          title: "Look up an order",
        },
      ],
    });
    await withBundledCompiledArtifacts(arrayCompiled, async () => {
      const { args } = createAgentDescriptionRouteArgs(() => source);
      await expect(args.describe()).resolves.toMatchObject({
        tools: [{ annotations, name: "lookup", title: "Look up an order" }],
      });
    });
  });

  it("caches per runtime session and reloads when the installed snapshot changes", async () => {
    const [first, second, third] = await Promise.all([
      compile("first"),
      compile("second"),
      compile("third"),
    ]);
    await withBundledCompiledArtifacts(first, async () => {
      const described = await loadDescribedAgent(source);
      expect(described.description.name).toBe("first");
      expect(await loadDescribedAgent(source)).toBe(described);

      await withBundledCompiledArtifacts(second, async () => {
        expect((await loadDescribedAgent(source)).description.name).toBe("second");
      });
      expect(await loadDescribedAgent(source)).toBe(described);

      setRuntimeSessionCompiledArtifacts(getActiveRuntimeSession(), third);
      expect((await loadDescribedAgent(source)).description.name).toBe("third");
    });
  });
});
