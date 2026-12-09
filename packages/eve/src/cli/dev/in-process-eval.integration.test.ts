// @linux-only: in-process eval harness over createAgent and hosts/local
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

describe("in-process defineEval runner over createAgent", () => {
  it("runs multi-turn HITL approval and denial defineEval suites without eve dev or disk fixtures", async () => {
    let deployRuns = 0;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const toolMessages = options.prompt.filter((message) => message.role === "tool");
          if (toolMessages.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ target: "prod" }),
              toolCallId: "call-deploy-1",
              toolName: "deploy",
            });
          }
          const resultText = JSON.stringify(toolMessages.at(-1)?.content);
          return textStreamResult(
            resultText.includes('"deployed":"prod"') ? "Deployed prod." : "Deploy cancelled.",
          );
        },
        modelId: "in-process-eval-model",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      instructions: "Deploy when asked.",
      model,
      modelContextWindowTokens: 128_000,
      name: "hitl-eval-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Deploy to target.",
          execute: async ({ target }: { readonly target: string }) => {
            deployRuns += 1;
            return { deployed: target };
          },
          inputSchema: {
            properties: { target: { type: "string" } },
            required: ["target"],
            type: "object",
          },
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const approveEval = defineEval({
        description: "Approving a call executes it before the model resumes.",
        async test(t) {
          const session = await t.session();
          const held = await session.send("Deploy prod.");
          const request = held.interactions[0];
          if (request === undefined) throw new Error("Expected pending approval.");
          const resumed = (
            await session.respond([{ interactionId: request.interactionId, optionId: "approve" }])
          ).expectOk();
          resumed.calledTool("deploy", {
            count: 1,
            output: { deployed: "prod" },
            status: "completed",
          });
          resumed.eventOrder([
            { data: { interactionId: request.interactionId }, type: "interaction.settled" },
            { data: { outcome: "completed" }, type: "call.settled" },
            { type: "model.started" },
            { data: { outcome: "completed" }, type: "turn.settled" },
          ]);
          resumed.messageIncludes("Deployed prod.");
        },
      });

      const denyEval = defineEval({
        description: "Denying a call does not execute the tool.",
        async test(t) {
          const session = await t.session();
          const held = await session.send("Deploy prod.");
          const request = held.interactions[0];
          if (request === undefined) throw new Error("Expected pending approval.");
          const denied = (
            await session.respond([{ interactionId: request.interactionId, optionId: "deny" }])
          ).expectOk();
          denied.messageIncludes("Deploy cancelled.");
        },
      });

      const approveResult = await harness.run({ ...approveEval, id: "hitl/approve" });
      expect(approveResult.error).toBeUndefined();
      expect(approveResult.verdict).toBe("passed");
      expect(deployRuns).toBe(1);

      const denyResult = await harness.run({ ...denyEval, id: "hitl/deny" });
      expect(denyResult.error).toBeUndefined();
      expect(denyResult.verdict).toBe("passed");
      expect(deployRuns).toBe(1);
    } finally {
      await harness.close();
    }
  });
});
