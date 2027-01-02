import { describe, expect, it } from "vitest";

import { defineTool } from "#tools/definition.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { developmentHostRouteRuntime } from "#routes/host-route-runtime.js";
import { createRouteInvokeTool } from "#routes/route-invoke-tool.js";

describe("createRouteInvokeTool", () => {
  it("loads and executes static tools on a bare agent without an initialized session projection", async () => {
    const agent = sessionAgentFromConfig({
      defaultTools: false,
      id: "invoke-test",
      instructions: "Test agent.",
      model: "openai/gpt-5.4",
      name: "invoke-test",
      tools: {
        echo: defineTool({
          description: "Echo input.",
          execute: async (input: { readonly text: string }) => ({ echoed: input.text }),
          inputSchema: {
            properties: { text: { type: "string" } },
            required: ["text"],
            type: "object",
          },
        }),
      },
    });

    const invoke = createRouteInvokeTool({
      agentName: "invoke-test",
      compiledArtifactsSource: { kind: "bundled" },
      requestUrl: "https://agent.example/eve/v1/webhook",
      runtime: developmentHostRouteRuntime(
        { appRoot: "/virtual/invoke-test", kind: "development" },
        { getAgent: () => agent, runtime: undefined as never },
      ),
    });

    await expect(
      invoke(
        "echo",
        { text: "hello" },
        {
          auth: {
            attributes: {},
            authenticator: "test",
            principalId: "anonymous",
            principalType: "anonymous",
          },
        },
      ),
    ).resolves.toMatchObject({
      outcome: "completed",
      output: { echoed: "hello" },
    });
  });
});
