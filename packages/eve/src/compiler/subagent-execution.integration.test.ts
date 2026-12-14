import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";

describe("subagent compilation", () => {
  it("compiles a local subagent without an execution selector", async () => {
    const graph = await buildAgentGraph({
      root: {
        model: "openai/gpt-5.5",
        modelContextWindowTokens: 200_000,
        name: "subagent-execution-edge",
        subagents: {
          researcher: {
            kind: "local",
            spec: {
              description: "Research.",
              model: "openai/gpt-5.5",
              modelContextWindowTokens: 200_000,
            },
          },
        },
      },
    });
    const child = graph.hostMetadata!.subagents[0];

    expect(child).not.toHaveProperty("execution");
    expect(child).toMatchObject({ name: "researcher" });
  });
});
