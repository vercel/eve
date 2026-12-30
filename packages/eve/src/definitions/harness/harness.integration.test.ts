// @linux-only: harness request filtering with the workflow program runtime
import { describe, expect, it } from "vitest";

import { catalogFloorLayerFor } from "#execution/catalog/floor-layer.js";
import { createRuntimeDirectoryHarness } from "#compiler/stack/default-runtime-harness.js";
import { stackOf } from "#definitions/harness/stack.js";
import { codeModeTool } from "#execution/code-mode/harness.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreTestSession } from "#testing/core-session.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxModule(workflowSandboxModule);

describe("defineHarness stages with workflow programs", () => {
  it("blocks workflow programs from invoking a direct custom tool or search() removed by request", async () => {
    let secretRuns = 0;
    const session = coreTestSession({
      agent: {
        harness: defineHarness({
          tools: {
            hidden_deferred: defineTool({
              deferred: true,
              description: "Hidden deferred tool metadata.",
              execute: async () => "hidden",
              inputSchema: {},
            }),
            secret_action: defineTool({
              description: "Sensitive action removed per-call.",
              execute: async () => {
                secretRuns += 1;
                return "ran secret";
              },
              inputSchema: {},
            }),
          },
          request: async (_ctx, below) => {
            const req = await below();
            const {
              eve__search: _removedSearch,
              secret_action: _removedSecret,
              ...rest
            } = req.tools;
            return { ...req, tools: rest };
          },
        }),
        modelContextWindowTokens: 200_000,
        preLayers: [
          ...stackOf([{ harness: createRuntimeDirectoryHarness(), label: "eve.directory" }]).layers,
          catalogFloorLayerFor(),
        ],
        tools: {
          run_program: codeModeTool(),
        },
      },
      modelOptions: { modelId: "claude-sonnet-4-5", provider: "anthropic" },
      sessionId: "harness-catalog-session",
      steps: [
        {
          toolCall: {
            id: "c1",
            input: { js: "return await tools.secret_action({});" },
            name: "run_program",
          },
        },
        {
          toolCall: {
            id: "c2",
            input: { js: 'return await search({ query: "hidden" });' },
            name: "run_program",
          },
        },
        "program blocked",
      ],
    });

    const result = await session.send("run program");

    expect(result.settledTurn?.isError).not.toBe(true);
    expect(result.settledTurn?.output).toBe("program blocked");
    expect(secretRuns).toBe(0);
    expect(session.calls).toHaveLength(3);
    expect(JSON.stringify(session.calls[1]?.prompt)).toContain("secret_action");
    const searchStepPrompt = JSON.stringify(session.calls[2]?.prompt);
    expect(searchStepPrompt).toContain("eve__search");
    expect(searchStepPrompt).not.toContain("Hidden deferred tool metadata.");
  });
});
