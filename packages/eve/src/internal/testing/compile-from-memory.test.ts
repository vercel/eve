import { describe, expect, it } from "vitest";

import { compileFromMemory } from "#internal/testing/compile-from-memory.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";

describe("compileFromMemory", () => {
  it("uses the ordinary source compiler for defaults and authored config", async () => {
    const { graph, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
    });
    const rootAgent = graph.root.agent;
    const rootMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;

    expect(rootAgent).toMatchObject({
      config: {
        model: { id: "openai/gpt-5.4" },
        name: "memory-agent",
        source: { logicalPath: "agent.ts", sourceKind: "module" },
      },
      sandbox: { logicalPath: "sandbox.ts" },
    });
    expect(rootMeta.bindings[rootAgent.config!.source!.sourceId]?.owner).toEqual({
      kind: "application",
    });
    expect(rootMeta.bindings[rootAgent.config!.source!.sourceId]?.usage).toEqual({
      compile: true,
      runtimeEntry: false,
    });
    expect(rootMeta.bindings[rootAgent.sandbox.sourceId]?.usage).toEqual({
      compile: true,
      runtimeEntry: true,
    });
    expect(rootMeta.sourceComposition.entries).toContainEqual(
      expect.objectContaining({
        kind: "shadowed",
        source: expect.objectContaining({
          logicalPath: "agent.ts",
          owner: expect.objectContaining({ kind: "framework" }),
        }),
        winnerSourceId: rootAgent.config!.source!.sourceId,
      }),
    );
  });

  it("projects authored tools and skills as selected programmatic modules", async () => {
    const execute = () => ({ ok: true });
    const { graph, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: [
        {
          name: "weather",
          description: "Gets the weather.",
          execute,
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
      skills: [{ name: "greetings", description: "Say hi", markdown: "# greet\n" }],
    });
    const rootAgent = graph.root.agent;
    const rootMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;

    const weather = rootAgent.tools.find((tool) => tool.name === "weather");
    expect(weather).toMatchObject({
      description: "Gets the weather.",
      execute,
      logicalPath: "tools/weather.ts",
    });
    expect(rootMeta.bindings[weather!.sourceId]?.owner).toEqual({ kind: "application" });

    const skill = rootAgent.skills.find((entry) => entry.name === "greetings");
    expect(skill).toMatchObject({
      description: "Say hi",
      logicalPath: "skills/greetings.ts",
      content: "# greet\n",
      name: "greetings",
      owner: { kind: "application" },
      sourceKind: "module",
    });
    expect(rootMeta.bindings[skill!.sourceId]?.owner).toEqual({ kind: "application" });
  });

  it("preserves app and agent roots", async () => {
    const { graph, hostMetadata } = await compileFromMemory({
      agentRoot: "/app/agent",
      appRoot: "/app",
      model: "openai/gpt-5.4",
      name: "custom-agent",
    });

    expect(hostMetadata).toMatchObject({
      agentName: "custom-agent",
      agentRoot: "/app/agent",
      appRoot: "/app",
    });
    expect(graph.root.agent.metadata).toMatchObject({
      agentRoot: "/app/agent",
      appRoot: "/app",
    });
  });
});
