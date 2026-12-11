// @linux-only: in-process agentRouter eval suite migrated from e2e/fixtures/agent-router
import { describe, expect, it } from "vitest";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { mockModel } from "#evals/mock-model.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("agentRouter defineEval suite (in-process over createAgent)", () => {
  it("runs agentRouter as a task invoking the root-copy agent without exposing recursive router metadata", async () => {
    const inspectAgents = defineWorkflowTool({
      description: "Return the workflow's available agent metadata.",
      execute: async (_input: Record<string, unknown>, ctx) => ctx.agents,
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
    });

    const agent = await createAgent({
      description: "Handle general tasks that do not belong to a specialist.",
      instructions: "Route tasks to the best available agent.",
      model: mockModel({
        modelId: "agent-router-parent",
        respond(request) {
          if (
            request.userMessages.some((message) => message.includes("Return the root-copy marker"))
          ) {
            if (request.tools.some((tool) => tool.name === "agent")) {
              throw new Error("The delegated root copy exposed the root-only agent router tool.");
            }
            const inspection = request.toolResults.find((entry) => entry.name === "inspect-agents");
            if (inspection === undefined) {
              return { toolCalls: [{ input: {}, name: "inspect-agents" }] };
            }
            if (Object.hasOwn(inspection.output as object, "agent")) {
              throw new Error("The delegated root copy exposed recursive agent metadata.");
            }
            return "AGENT-ROUTER-ROOT-COPY-OK";
          }
          const taskResult = request.messages.find(
            (message) => message.role === "user" && message.text.startsWith("<task_result"),
          );
          if (taskResult !== undefined) return taskResult.text;
          if (request.toolResults.some((entry) => entry.name === "agent")) {
            return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
          }
          return {
            toolCalls: [{ input: { message: "Return the root-copy marker." }, name: "agent" }],
          };
        },
      }),
      modelContextWindowTokens: 1_000_000,
      name: "agent-router-in-process",
      sandbox: JustBashSandbox.environment(),
      tool: false,
      tools: {
        agent: agentRouter(),
        "inspect-agents": inspectAgents,
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run({
        ...defineEval({
          description:
            "agentRouter runs as a task that invokes the root-copy agent, and eve__task_wait delivers its result.",
          async test(t) {
            const turn = await t.send("Route this task.");

            turn.expectOk();
            turn.messageIncludes("AGENT-ROUTER-ROOT-COPY-OK");
            turn.calledTool("agent", { count: 1 });
            turn.calledTool("eve__task_wait", { count: 1 });
            turn.event("task.started", { count: 1, data: { kind: "tool", name: "agent" } });
            turn.event("task.ended", { count: 1, data: { outcome: "completed" } });
            turn.calledTool("eve__task_wait", { count: 1, status: "completed" });
            turn.event("child.opened", { count: 1, data: { name: "agent" } });
            t.succeeded();
            t.noFailedCalls();
          },
        }),
        id: "agent-router/root-copy",
      });
      expect(result.error).toBeUndefined();
      expect(result.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
  }, 60_000);
});
