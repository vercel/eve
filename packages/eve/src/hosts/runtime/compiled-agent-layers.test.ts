import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { coreAgentStepLifecycleOf, createCoreAgent } from "#embed/core-agent.js";
import { disableTool } from "#tools/definition.js";
import { toCompiledCoreAgentInput } from "./compiled-agent-layers.js";
import { createRuntimeStepLifecycle } from "./inline-agent-layers.js";

describe("toCompiledCoreAgentInput", () => {
  it("lowers local static subagents and preserves bound stepLifecycle on parent and child nodes", async () => {
    const graph = await buildAgentGraph({
      root: {
        model: "openai/gpt-5.4",
        name: "coordinator",
        subagents: {
          researcher: {
            kind: "local",
            spec: {
              description: "Researches topics.",
              model: "anthropic/claude-sonnet-5",
            },
          },
        },
      },
    });
    const lifecycle = createRuntimeStepLifecycle();
    try {
      const lowered = await toCompiledCoreAgentInput(graph, lifecycle);
      expect(lowered.name).toBe("coordinator");
      expect(coreAgentStepLifecycleOf(lowered)).toBeDefined();
      expect(lowered.subagents?.researcher?.description).toBe("Researches topics.");
      expect(coreAgentStepLifecycleOf(lowered.subagents!.researcher!)).toBeDefined();
      expect(coreAgentStepLifecycleOf(lowered.subagents!.researcher!)).not.toBe(
        coreAgentStepLifecycleOf(lowered),
      );
      const compiledToolsLayer = lowered.postLayers?.find(
        (layer) => layer.id === "eve.compiled-tools",
      );
      expect(compiledToolsLayer?.staticTools?.has("agent")).toBeFalsy();
      expect(createCoreAgent(lowered).tools.get("agent")?.description).toContain(
        "- researcher: Researches topics.",
      );
    } finally {
      await lifecycle.close();
    }
  });

  it("fails fast on dynamic subagents", async () => {
    const graph = await buildAgentGraph({
      root: {
        model: "openai/gpt-5.4",
        name: "dynamic-root",
        subagents: {
          helper: {
            kind: "dynamic",
            resolver: defineDynamic(() =>
              defineAgent({ description: "Helper.", model: "openai/gpt-5.4" }),
            ),
          },
        },
      },
    });
    await expect(toCompiledCoreAgentInput(graph)).rejects.toThrow(
      /dynamic subagents.*"helper".*not supported by createRuntime\(\)/,
    );
  });

  it("fails fast on remote subagents", async () => {
    const graph = await buildAgentGraph({
      root: {
        model: "openai/gpt-5.4",
        name: "remote-root",
        subagents: {
          billing: {
            definition: defineRemoteAgent({
              description: "Billing service.",
              url: "https://billing.example.com",
            }),
            kind: "remote",
          },
        },
      },
    });
    await expect(toCompiledCoreAgentInput(graph)).rejects.toThrow(
      /remote subagent "billing".*not supported by createRuntime\(\)/,
    );
  });

  it("fails fast on deferred subagents", async () => {
    const graph = await buildAgentGraph({
      root: {
        model: "openai/gpt-5.4",
        name: "deferred-root",
        subagents: {
          specialist: {
            kind: "local",
            spec: {
              description: "Specialist.",
              model: "openai/gpt-5.4",
              tool: "deferred",
            },
          },
        },
      },
    });
    await expect(toCompiledCoreAgentInput(graph)).rejects.toThrow(
      /Compiled subagent "specialist" uses tool: "deferred", which is not supported by createRuntime\(\)/,
    );
  });

  it("omits subagents hidden by a same-named disableTool() export", async () => {
    const graph = await buildAgentGraph(
      {
        root: {
          model: "openai/gpt-5.4",
          name: "filtered-root",
          subagents: {
            "admin-review": {
              kind: "local",
              spec: { description: "Admin review specialist.", model: "openai/gpt-5.4" },
            },
            researcher: {
              kind: "local",
              spec: { description: "Public researcher.", model: "openai/gpt-5.4" },
            },
          },
        },
      },
      {
        extraModules: [
          {
            logicalPath: "tools/admin/review.ts",
            loadNamespace: async () => ({ default: disableTool() }),
          },
        ],
      },
    );
    const lowered = await toCompiledCoreAgentInput(graph);
    expect(Object.keys(lowered.subagents ?? {})).toEqual(["researcher"]);
    const agentToolDescription = createCoreAgent(lowered).tools.get("agent")?.description ?? "";
    expect(agentToolDescription).toContain("- researcher: Public researcher.");
    expect(agentToolDescription).not.toContain("admin-review");
  });
});
