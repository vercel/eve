// @linux-only: in-process "use step" helpers called from serve workflow tools
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineWorkflowTool, type WorkflowStepToolContext } from "#tools/workflow-definition.js";

function latestTaskResult(request: MockModelRequest, toolName: string): string | undefined {
  const pattern = new RegExp(
    `<task_result [^>]*tool="${toolName}"[^>]*>([\\s\\S]*?)</task_result>`,
    "g",
  );
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const bodies = [...message.text.matchAll(pattern)].map((match) => match[1]!);
    if (bodies.length > 0) return bodies.at(-1);
  }
  return undefined;
}

function startedTaskId(request: MockModelRequest, toolName: string): string | undefined {
  for (const result of [...request.toolResults].reverse()) {
    if (result.name !== toolName) continue;
    const match = /Started task (\S+?)\.(?:\s|$)/u.exec(String(result.output));
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function countTaskResults(request: MockModelRequest, toolName: string): number {
  return request.messages.filter(
    (m) =>
      m.role === "user" && m.text.includes("<task_result") && m.text.includes(`tool="${toolName}"`),
  ).length;
}

async function shout(
  text: string,
  ctx: Pick<WorkflowStepToolContext, "getSandbox" | "session">,
): Promise<string> {
  "use step";
  const sandbox = await ctx.getSandbox();
  const { stdout } = await sandbox.run({
    command: `echo ${text} | tr a-z A-Z`,
  });
  return `${stdout.trim()}@${ctx.session.turn.id}`;
}

describe("serve workflow tools in process", () => {
  it('lets "use step" helpers open the sandbox on every call a serve body receives, with that call\'s turn', async () => {
    const agent = await createAgent({
      instructions: "Shout when asked.",
      model: mockModel({
        modelId: "serve-step-capabilities",
        respond(request) {
          const message = request.lastUserMessage ?? "";
          if (message.includes("SHOUT_ONE")) {
            const res = latestTaskResult(request, "with_serve");
            if (res !== undefined) return `ONE:${res}`;
            if (request.toolResults.some((r) => r.name === "with_serve")) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return {
              toolCalls: [{ input: { text: "hello" }, name: "with_serve" }],
            };
          }
          if (message.includes("SHOUT_TWO")) {
            const taskId = startedTaskId(request, "with_serve");
            if (countTaskResults(request, "with_serve") >= 2) {
              return `TWO:${latestTaskResult(request, "with_serve")}`;
            }
            const last = request.toolResults.at(-1);
            if (
              last?.isError === true ||
              String(last?.output ?? "").includes("No tasks are working")
            ) {
              return `TWO:${JSON.stringify(last?.output)}`;
            }
            if (request.toolResults.filter((r) => r.name === "with_serve").length >= 2) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return {
              toolCalls: [{ input: { taskId, text: "again" }, name: "with_serve" }],
            };
          }
          return `Reply: ${message}`;
        },
      }),
      modelContextWindowTokens: 128_000,
      name: "serve-step-capabilities",
      sandbox: JustBashSandbox.environment(),
      tools: {
        with_serve: defineWorkflowTool({
          description: "A workflow tool whose step opens the sandbox.",
          inputSchema: z.object({ text: z.string() }),
          async serve(receive, ctx) {
            for (;;) {
              const call = await receive();
              ctx.reply(await shout(call.input.text, ctx));
            }
          },
        }),
      },
    });
    const harness = await createInProcessEvalHarness(agent);
    try {
      const evaluation = defineEval({
        description: "A serve body's step helper opens the sandbox for each call.",
        async test(t) {
          const session = await t.session();
          const first = (await session.send("SHOUT_ONE")).expectOk();
          first.messageIncludes("HELLO@");
          const second = (await session.send("SHOUT_TWO")).expectOk();
          second.messageIncludes("AGAIN@");
          const firstTurnId = /HELLO@(\S+)/u.exec(first.reply ?? "")?.[1];
          const secondTurnId = /AGAIN@(\S+)/u.exec(second.reply ?? "")?.[1];
          expect(firstTurnId, first.reply).toBeDefined();
          expect(secondTurnId, second.reply).toBeDefined();
          expect(secondTurnId).not.toBe(firstTurnId);
        },
      });
      const res = await harness.run(
        { ...evaluation, id: "workflow-tools/serve-step-sandbox" },
        { timeoutMs: 60_000 },
      );
      expect(res.error, `failed: ${res.error}`).toBeUndefined();
      expect(res.verdict, `assertions=${JSON.stringify(res.assertions)}`).toBe("passed");
    } finally {
      await harness.close();
    }
  }, 120_000);
});
