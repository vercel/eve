// @linux-only: harness request filtering with the workflow program runtime
import { describe, expect, it } from "vitest";

import { catalogLayer } from "#compiler/stack/catalog.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { installWorkflowSandboxRuntime } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxRuntime();

describe("defineHarness stages with workflow programs", () => {
  it("blocks workflow programs from invoking a direct custom tool or search() removed by request", async () => {
    let secretRuns = 0;
    const { calls, model } = createScriptedModel(
      [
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
      { modelId: "claude-sonnet-4-5", provider: "anthropic" },
    );

    const programDriver: ContinuationDriver = {
      ...codeModeContinuationDriver,
      start(args) {
        return codeModeContinuationDriver.start?.({
          ...args,
          definition:
            args.toolName === "run_program"
              ? { ...args.definition!, workflowProgram: { maxSubagents: 100, tools: true } }
              : args.definition,
        });
      },
    };

    const core = createCoreAgent({
      harness: defineHarness({
        provideTools: {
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
          const { eve__search: _removedSearch, secret_action: _removedSecret, ...rest } = req.tools;
          return { ...req, tools: rest };
        },
      }),
      model,
      modelContextWindowTokens: 200_000,
      tools: {
        run_program: defineTool({
          description: "Execute a JS workflow program.",
          execute: async () => "unhandled",
          inputSchema: {
            additionalProperties: false,
            properties: { js: { type: "string" } },
            required: ["js"],
            type: "object",
          },
        }),
      },
    });
    const runtime = createFencedActorRuntime({
      cacheScope: core.cacheScope,
      continuations: [programDriver],
      harness: { ...core.harness, layers: [catalogLayer, ...core.harness.layers] },
      resolveModel: core.resolveModel,
      storage: createMemoryStorage(),
    });
    const result = await runtime.deliver("harness-catalog-session", { message: "run program" });

    expect(result.settledTurn?.isError).not.toBe(true);
    expect(result.settledTurn?.output).toBe("program blocked");
    expect(secretRuns).toBe(0);
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[1]?.prompt)).toContain("secret_action");
    const searchStepPrompt = JSON.stringify(calls[2]?.prompt);
    expect(searchStepPrompt).toContain("eve__search");
    expect(searchStepPrompt).not.toContain("Hidden deferred tool metadata.");
  });
});
