// @linux-only: in-process HITL approval, once-grant, continuation, and budget matrix over createAgent
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { mockModel } from "#evals/mock-model.js";
import { always, once } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

describe("HITL approval, once-grant, continuation, and budget matrix (in-process over createAgent)", () => {
  it("reuses once() session grants and cancels superseded approvals cleanly on follow-up turns", async () => {
    let changeAExecutions = 0;
    let changeBExecutions = 0;
    let echoExecutions = 0;

    const model = mockModel({
      modelId: "hitl-matrix-model",
      respond(request) {
        const text = request.lastUserMessage ?? "";
        const results = request.toolResults;

        if (text.includes("First echo")) {
          if (results.some((r) => r.name === "guarded-echo")) {
            return `First echo done (${echoExecutions}).`;
          }
          return {
            toolCalls: [{ id: "echo-1", input: { text: "first" }, name: "guarded-echo" }],
          };
        }
        if (text.includes("Second echo")) {
          if (results.filter((r) => r.name === "guarded-echo").length >= 2) {
            return `Second echo done (${echoExecutions}).`;
          }
          return {
            toolCalls: [{ id: "echo-2", input: { text: "second" }, name: "guarded-echo" }],
          };
        }
        if (text.includes("Prepare change A")) {
          if (results.some((r) => r.name === "change-a")) return "Change A applied.";
          return { toolCalls: [{ id: "change-a-1", input: {}, name: "change-a" }] };
        }
        if (text.includes("Read the draft")) {
          if (results.some((r) => r.name === "read-draft")) return "Draft status: ready.";
          return { toolCalls: [{ id: "read-draft-1", input: {}, name: "read-draft" }] };
        }
        if (text.includes("Prepare change B")) {
          if (results.some((r) => r.name === "read-draft")) return "Draft status: ready after B.";
          if (results.some((r) => r.name === "change-b")) {
            return { toolCalls: [{ id: "read-after-b", input: {}, name: "read-draft" }] };
          }
          return { toolCalls: [{ id: "change-b-1", input: {}, name: "change-b" }] };
        }
        if (text.includes("Trigger tool error")) {
          if (results.some((r) => r.name === "failing-tool")) return "Recovered from tool error.";
          return { toolCalls: [{ id: "fail-1", input: {}, name: "failing-tool" }] };
        }
        if (text.includes("Trigger invalid input")) {
          if (results.some((r) => r.name === "strict-tool")) return "Handled invalid input.";
          return {
            toolCalls: [{ id: "strict-1", input: { count: "not-a-number" }, name: "strict-tool" }],
          };
        }
        return { text: "Plain reply.", usage: { inputTokens: 10, outputTokens: 5 } };
      },
    });

    const agent = await createAgent({
      instructions: "Execute requested tools.",
      model,
      modelContextWindowTokens: 128_000,
      name: "hitl-matrix-in-process",
      sandbox: JustBashSandbox.environment(),
      tools: {
        "change-a": defineTool({
          approval: always(),
          description: "Apply change A.",
          execute: () => {
            changeAExecutions += 1;
            return { executions: changeAExecutions };
          },
          inputSchema: z.object({}),
        }),
        "change-b": defineTool({
          approval: always(),
          description: "Apply change B.",
          execute: () => {
            changeBExecutions += 1;
            return { executions: changeBExecutions };
          },
          inputSchema: z.object({}),
        }),
        "failing-tool": defineTool({
          description: "Always throws.",
          execute: () => {
            throw new Error("expected-tool-failure");
          },
          inputSchema: z.object({}),
        }),
        "guarded-echo": defineTool({
          approval: once(),
          description: "Echo once approved for the session.",
          execute: ({ text }) => {
            echoExecutions += 1;
            return { echoed: text, executions: echoExecutions };
          },
          inputSchema: z.object({ text: z.string() }),
        }),
        "read-draft": defineTool({
          description: "Read current draft status.",
          execute: () => ({ status: "ready" }),
          inputSchema: z.object({}),
        }),
        "strict-tool": defineTool({
          description: "Requires a numeric count.",
          execute: ({ count }) => ({ count }),
          inputSchema: z.object({ count: z.number() }),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const onceEval = await harness.run({
        ...defineEval({
          description: "A once() approval grant is reused across later turns in the same session.",
          async test(t) {
            const first = await t.send("First echo please.");
            const req = first.session.requireInteraction({
              display: "confirmation",
              toolName: "guarded-echo",
            });
            const approved = (
              await first.session.respond([
                { interactionId: req.interactionId, optionId: "approve" },
              ])
            ).expectOk();
            approved.calledTool("guarded-echo", { count: 1, status: "completed" });
            approved.messageIncludes("First echo done");

            const second = (await first.session.send("Second echo please.")).expectOk();
            second.notEvent("interaction.opened");
            second.calledTool("guarded-echo", { count: 1, status: "completed" });
            second.messageIncludes("Second echo done");
          },
        }),
        id: "hitl-matrix/once-grant",
      });
      expect(onceEval.error).toBeUndefined();
      expect(onceEval.verdict).toBe("passed");

      const continuationCases = [
        {
          expectedReply: "Draft status: ready.",
          expectedTool: "read-draft",
          id: "hitl-matrix/continuation-read",
          prompt: "Read the draft status.",
        },
        {
          expectedReply: "Recovered from tool error.",
          expectedTool: "failing-tool",
          id: "hitl-matrix/continuation-tool-error",
          prompt: "Trigger tool error now.",
        },
        {
          expectedReply: "Handled invalid input.",
          expectedTool: "strict-tool",
          id: "hitl-matrix/continuation-invalid-input",
          prompt: "Trigger invalid input now.",
        },
      ] as const;

      for (const testCase of continuationCases) {
        const res = await harness.run({
          ...defineEval({
            description: `An older pending approval is cancelled without silencing ${testCase.id}.`,
            async test(t) {
              const parked = await t.send("Prepare change A.");
              const approvalA = parked.session.requireInteraction({
                display: "confirmation",
                toolName: "change-a",
              });
              const follow = (await parked.session.send(testCase.prompt)).expectOk();
              follow.messageIncludes(testCase.expectedReply);
              follow.event("interaction.settled", {
                count: 1,
                data: { interactionId: approvalA.interactionId, outcome: "withdrawn" },
              });
            },
          }),
          id: testCase.id,
        });
        expect(res.error, testCase.id).toBeUndefined();
        expect(res.verdict, testCase.id).toBe("passed");
      }

      const siblingEval = await harness.run({
        ...defineEval({
          description:
            "Approving sibling B completes B and its follow-up read while A stays unexecuted.",
          async test(t) {
            const first = await t.send("Prepare change A.");
            const approvalA = first.session.requireInteraction({
              display: "confirmation",
              toolName: "change-a",
            });
            const second = await first.session.send("Prepare change B and read.");
            const approvalB = second.session.requireInteraction({
              display: "confirmation",
              toolName: "change-b",
            });
            const approved = (
              await first.session.respond([
                { interactionId: approvalB.interactionId, optionId: "approve" },
              ])
            ).expectOk();
            approved.messageIncludes("Draft status: ready after B.");
            approved.calledTool("change-b", { count: 1, status: "completed" });
            second.event("interaction.settled", {
              count: 1,
              data: { interactionId: approvalA.interactionId, outcome: "withdrawn" },
            });
          },
        }),
        id: "hitl-matrix/continuation-approve-sibling",
      });
      expect(siblingEval.error).toBeUndefined();
      expect(siblingEval.verdict).toBe("passed");
      expect(changeAExecutions).toBe(0);
      expect(changeBExecutions).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it("handles budget hold, continue, stop, and cancel in-process", async () => {
    const model = mockModel({
      modelId: "hitl-budget-model",
      respond(request) {
        const text = request.lastUserMessage ?? "";
        if (text.includes("Spend budget")) {
          return { text: "Budget spent.", usage: { inputTokens: 600, outputTokens: 100 } };
        }
        return {
          text: "Status note after continue.",
          usage: { inputTokens: 50, outputTokens: 20 },
        };
      },
    });

    const agent = await createAgent({
      instructions: "Report status notes.",
      limits: {
        sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 500,
      },
      model,
      modelContextWindowTokens: 128_000,
      name: "hitl-budget-in-process",
      sandbox: JustBashSandbox.environment(),
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const continueRes = await harness.run({
        ...defineEval({
          description: "Continue grants a fresh budget window and finishes the held turn.",
          async test(t) {
            const first = (await t.send("Spend budget.")).expectOk();
            const held = await first.session.send("Check status after limit.");
            const req = held.session.requireInteraction({ kind: "budget" });
            const resumed = (
              await first.session.respond([
                { interactionId: req.interactionId, optionId: "approve" },
              ])
            ).expectOk();
            resumed.messageIncludes("Status note after continue.");
          },
        }),
        id: "hitl-matrix/budget-continue",
      });
      expect(continueRes.error).toBeUndefined();
      expect(continueRes.verdict).toBe("passed");

      const stopRes = await harness.run({
        ...defineEval({
          description: "Stop declines the budget question and cancels the held turn.",
          async test(t) {
            const first = (await t.send("Spend budget.")).expectOk();
            const held = await first.session.send("Check status after limit.");
            const req = held.session.requireInteraction({ kind: "budget" });
            const stopped = await first.session.respond([
              { interactionId: req.interactionId, optionId: "deny" },
            ]);
            stopped.event("interaction.settled", {
              count: 1,
              data: { interactionId: req.interactionId, outcome: "declined" },
            });
            stopped.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          },
        }),
        id: "hitl-matrix/budget-stop",
      });
      expect(stopRes.error).toBeUndefined();
      expect(stopRes.verdict).toBe("passed");

      const cancelRes = await harness.run({
        ...defineEval({
          description:
            "Cancelling the session withdraws the open budget question and cancels the turn.",
          async test(t) {
            const first = (await t.send("Spend budget.")).expectOk();
            const held = await first.session.send("Check status after limit.");
            const req = held.session.requireInteraction({ kind: "budget" });
            const live = t.target
              .attach(held.session.id!, { startIndex: held.session.state!.streamIndex })
              .watch();
            await held.session.cancel();
            const cancelled = await live.result();
            cancelled.event("interaction.settled", {
              count: 1,
              data: { interactionId: req.interactionId, outcome: "interrupted" },
            });
            cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          },
        }),
        id: "hitl-matrix/budget-cancel",
      });
      expect(cancelRes.error).toBeUndefined();
      expect(cancelRes.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
  });
});
