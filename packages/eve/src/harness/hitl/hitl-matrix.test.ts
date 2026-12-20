import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { always, once } from "#public/tools/approval/index.js";
import { coreTestSession, ofType } from "#testing/core-session.js";
import { defineTool } from "#tools/definition.js";

function lastUserText(options: LanguageModelV4CallOptions): string {
  const users = options.prompt.filter((message) => message.role === "user");
  const last = users.at(-1);
  if (last === undefined) return "";
  return last.content
    .filter(
      (part): part is { readonly type: "text"; readonly text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("\n");
}

function toolResultNames(options: LanguageModelV4CallOptions): string[] {
  return options.prompt.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolName] : []))
      : [],
  );
}

describe("HITL approval, once-grant, continuation, and budget matrix over coreTestSession", () => {
  it("reuses once() session grants and cancels superseded approvals cleanly on follow-up turns", async () => {
    let changeAExecutions = 0;
    let changeBExecutions = 0;
    let echoExecutions = 0;

    const openMatrixSession = (sessionId: string) =>
      coreTestSession({
        agent: {
          defaultTools: false,
          instructions: "Execute requested tools.",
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
              execute: (): { readonly ok: boolean } => {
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
        },
        sessionId,
        steps: (options) => {
          const text = lastUserText(options);
          const results = toolResultNames(options);

          if (text.includes("First echo")) {
            if (results.includes("guarded-echo")) return `First echo done (${echoExecutions}).`;
            return { toolCall: { id: "echo-1", input: { text: "first" }, name: "guarded-echo" } };
          }
          if (text.includes("Second echo")) {
            if (results.filter((name) => name === "guarded-echo").length >= 2) {
              return `Second echo done (${echoExecutions}).`;
            }
            return { toolCall: { id: "echo-2", input: { text: "second" }, name: "guarded-echo" } };
          }
          if (text.includes("Prepare change A")) {
            if (results.includes("change-a")) return "Change A applied.";
            return { toolCall: { id: "change-a-1", input: {}, name: "change-a" } };
          }
          if (text.includes("Read the draft")) {
            if (results.includes("read-draft")) return "Draft status: ready.";
            return { toolCall: { id: "read-draft-1", input: {}, name: "read-draft" } };
          }
          if (text.includes("Prepare change B")) {
            if (results.includes("read-draft")) return "Draft status: ready after B.";
            if (results.includes("change-b")) {
              return { toolCall: { id: "read-after-b", input: {}, name: "read-draft" } };
            }
            return { toolCall: { id: "change-b-1", input: {}, name: "change-b" } };
          }
          if (text.includes("Trigger tool error")) {
            if (results.includes("failing-tool")) return "Recovered from tool error.";
            return { toolCall: { id: "fail-1", input: {}, name: "failing-tool" } };
          }
          if (text.includes("Trigger invalid input")) {
            if (results.includes("strict-tool")) return "Handled invalid input.";
            return {
              toolCall: { id: "strict-1", input: { count: "not-a-number" }, name: "strict-tool" },
            };
          }
          return { text: "Plain reply.", usage: { inputTokens: 10, outputTokens: 5 } };
        },
      });

    const onceSession = openMatrixSession("hitl-matrix-once-grant");
    expect((await onceSession.send("First echo please.")).status).toBe("parked");
    const [req1] = await onceSession.pending();
    expect(req1?.request.display).toBe("confirmation");
    const approved1 = await onceSession.answer(req1!.interactionId, { optionId: "approve" });
    expect(approved1.status).toBe("idle");
    expect(approved1.settledTurn?.output).toBe("First echo done (1).");

    const beforeSecond = (await onceSession.readEvents()).length;
    const second = await onceSession.send("Second echo please.");
    expect(second.status).toBe("idle");
    expect(second.settledTurn?.output).toBe("Second echo done (2).");
    const secondEvents = (await onceSession.readEvents()).slice(beforeSecond);
    expect(ofType(secondEvents, "interaction.opened")).toEqual([]);

    const continuationCases = [
      {
        expectedReply: "Draft status: ready.",
        id: "hitl-matrix-continuation-read",
        prompt: "Read the draft status.",
      },
      {
        expectedReply: "Recovered from tool error.",
        id: "hitl-matrix-continuation-tool-error",
        prompt: "Trigger tool error now.",
      },
      {
        expectedReply: "Handled invalid input.",
        id: "hitl-matrix-continuation-invalid-input",
        prompt: "Trigger invalid input now.",
      },
    ] as const;

    for (const testCase of continuationCases) {
      const s = openMatrixSession(testCase.id);
      expect((await s.send("Prepare change A.")).status).toBe("parked");
      const [approvalA] = await s.pending();
      const follow = await s.send(testCase.prompt);
      expect(follow.status).toBe("idle");
      expect(follow.settledTurn?.output).toBe(testCase.expectedReply);
      expect(ofType(await s.readEvents(), "interaction.settled")).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            interactionId: approvalA!.interactionId,
            outcome: "withdrawn",
          }),
        }),
      );
    }

    const sibling = openMatrixSession("hitl-matrix-approve-sibling");
    expect((await sibling.send("Prepare change A.")).status).toBe("parked");
    const [approvalA] = await sibling.pending();
    expect((await sibling.send("Prepare change B and read.")).status).toBe("parked");
    const [approvalB] = await sibling.pending();
    expect(approvalB?.interactionId).not.toBe(approvalA?.interactionId);

    const approvedB = await sibling.answer(approvalB!.interactionId, { optionId: "approve" });
    expect(approvedB.status).toBe("idle");
    expect(approvedB.settledTurn?.output).toBe("Draft status: ready after B.");
    expect(ofType(await sibling.readEvents(), "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: approvalA!.interactionId,
          outcome: "withdrawn",
        }),
      }),
    );
    expect(changeAExecutions).toBe(0);
    expect(changeBExecutions).toBe(1);
  });

  it("handles budget hold, continue, stop, and cancel", async () => {
    const openBudgetSession = (sessionId: string) =>
      coreTestSession({
        agent: {
          defaultTools: false,
          instructions: "Report status notes.",
          limits: {
            sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 500,
          },
        },
        sessionId,
        steps: (options) =>
          lastUserText(options).includes("Spend budget")
            ? { text: "Budget spent.", usage: { inputTokens: 600, outputTokens: 100 } }
            : { text: "Status note after continue.", usage: { inputTokens: 50, outputTokens: 20 } },
      });

    const sContinue = openBudgetSession("hitl-budget-continue");
    expect((await sContinue.send("Spend budget.")).status).toBe("idle");
    expect((await sContinue.send("Check status after limit.")).status).toBe("parked");
    const [reqContinue] = await sContinue.pending();
    expect(reqContinue?.request.kind).toBe("budget");
    const resumed = await sContinue.answer(reqContinue!.interactionId, { optionId: "approve" });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("Status note after continue.");

    const sStop = openBudgetSession("hitl-budget-stop");
    await sStop.send("Spend budget.");
    await sStop.send("Check status after limit.");
    const [reqStop] = await sStop.pending();
    await sStop.answer(reqStop!.interactionId, { optionId: "deny" });
    const stopEvents = await sStop.readEvents();
    expect(ofType(stopEvents, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: reqStop!.interactionId,
          outcome: "declined",
        }),
      }),
    );
    expect(ofType(stopEvents, "turn.settled").at(-1)?.data).toMatchObject({
      outcome: "cancelled",
    });

    const sCancel = openBudgetSession("hitl-budget-cancel");
    await sCancel.send("Spend budget.");
    await sCancel.send("Check status after limit.");
    const [reqCancel] = await sCancel.pending();
    await sCancel.cancel();
    const cancelEvents = await sCancel.readEvents();
    expect(ofType(cancelEvents, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: reqCancel!.interactionId,
          outcome: "interrupted",
        }),
      }),
    );
    expect(ofType(cancelEvents, "turn.settled").at(-1)?.data).toMatchObject({
      outcome: "cancelled",
    });
  });
});
