import { describe, expect, it } from "vitest";

import { compileAgentSpec } from "#compiler/normalize-manifest.js";

describe("subagent compilation", () => {
  it("compiles a local subagent without an execution selector", async () => {
    const { manifest } = await compileAgentSpec({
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
    const child = manifest.subagents[0];

    expect(child).not.toHaveProperty("execution");
    expect(child).toMatchObject({ name: "researcher" });
  });
});
