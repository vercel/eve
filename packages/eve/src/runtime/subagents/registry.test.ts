import { describe, expect, it } from "vitest";

import { createRuntimeSubagentRegistry } from "#runtime/subagents/registry.js";
import type { ResolvedRuntimeSubagentNode } from "#runtime/types.js";

const SUBAGENT_TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    message: {
      type: "string",
      description: "Self-contained instructions for the agent.",
    },
  },
  required: ["message"],
  additionalProperties: false,
} as const;

function subagent(
  tool?: boolean,
  name = "researcher",
  description = "Research difficult questions.",
): ResolvedRuntimeSubagentNode {
  return {
    description,
    kind: "subagent",
    logicalPath: `subagents/${name}`,
    name,
    nodeId: `subagents/${name}`,
    sourceId: `subagents/${name}`,
    sourceKind: "module",
    tool,
  };
}

describe("createRuntimeSubagentRegistry", () => {
  it("lowers local subagent inputs into serializable model-visible tools with a uniform messaging schema", () => {
    const registry = createRuntimeSubagentRegistry({
      subagents: [
        subagent(undefined, "researcher", "Investigate one task in depth."),
        subagent(undefined, "reviewer", "Review one draft for clarity."),
      ],
    });

    expect(registry.preparedTools).toMatchObject([
      {
        description: "Investigate one task in depth.",
        inputSchema: SUBAGENT_TOOL_INPUT_SCHEMA,
        kind: "subagent",
        logicalPath: "subagents/researcher",
        name: "researcher",
        nodeId: "subagents/researcher",
        sourceId: "subagents/researcher",
      },
      {
        description: "Review one draft for clarity.",
        inputSchema: SUBAGENT_TOOL_INPUT_SCHEMA,
        kind: "subagent",
        logicalPath: "subagents/reviewer",
        name: "reviewer",
        nodeId: "subagents/reviewer",
        sourceId: "subagents/reviewer",
      },
    ]);
  });

  it("registers a tool-disabled subagent without preparing a model tool", () => {
    const registry = createRuntimeSubagentRegistry({ subagents: [subagent(false)] });

    expect(registry.preparedTools).toEqual([]);
    expect(registry.subagentsByName.has("researcher")).toBe(true);
    expect(registry.subagentsByNodeId.has("subagents/researcher")).toBe(true);
  });

  it("applies a same-named disabled tool without removing the subagent", () => {
    const registry = createRuntimeSubagentRegistry({
      disabledToolNames: ["researcher"],
      subagents: [subagent()],
    });

    expect(registry.preparedTools).toEqual([]);
    expect(registry.subagentsByName.has("researcher")).toBe(true);
  });

  it("allows an authored wrapper to use a tool-disabled subagent name", () => {
    const registry = createRuntimeSubagentRegistry({
      reservedToolNames: ["researcher"],
      subagents: [subagent(false)],
    });

    expect(registry.preparedTools).toEqual([]);
    expect(registry.subagentsByName.has("researcher")).toBe(true);
  });

  it("rejects an authored tool that collides with a model-visible subagent", () => {
    expect(() =>
      createRuntimeSubagentRegistry({
        reservedToolNames: ["researcher"],
        subagents: [subagent()],
      }),
    ).toThrow('Subagent "researcher" collides with another runtime-visible tool name.');
  });

  it.each([true, false])("rejects a subagent in eve's namespace with tool %s", (tool) => {
    expect(() =>
      createRuntimeSubagentRegistry({ subagents: [subagent(tool, "eve__task_wait")] }),
    ).toThrow(
      'Subagent "subagents/eve__task_wait" uses the reserved name "eve__task_wait". Rename its path; eve reserves the "eve" namespace for its built-in tools.',
    );
  });

  it("lets a model-visible subagent take a built-in tool's former name", () => {
    const registry = createRuntimeSubagentRegistry({ subagents: [subagent(true, "task_wait")] });

    expect(registry.preparedTools.map((tool) => tool.name)).toEqual(["task_wait"]);
  });
});
