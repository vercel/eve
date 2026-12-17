// @linux-only: in-memory workflow tool cancellation
import { expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createSession } from "#hosts/local/dev-session.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";
import { defineTool } from "#tools/definition.js";
import { workflow } from "#tools/provided/workflow.js";

it("cancels and drains an unfinished inline tool before continuing a failed workflow", async () => {
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const agent = await createAgent({
    name: "program-cleanup",
    instructions: "Process requests.",
    model: mockModel({
      modelId: "program-cleanup",
      respond(request) {
        if (request.toolResults.length) {
          events.push("continued");
          return "Done";
        }
        return {
          toolCalls: [
            {
              name: "workflow",
              input: { js: 'void tools.hold({}); await tools.ready({}); throw new Error("stop");' },
            },
          ],
        };
      },
    }),
    tools: {
      workflow: workflow({ mode: "execute", tools: true }),
      ready: defineTool({
        description: "Wait for the resource.",
        inputSchema: z.object({}),
        execute: async () => {
          await started.promise;
          return true;
        },
      }),
      hold: defineTool({
        description: "Hold a resource until cancelled.",
        inputSchema: z.object({}),
        async execute(_, ctx) {
          started.resolve();
          await new Promise<void>((resolve) =>
            ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          events.push("released");
          return true;
        },
      }),
    },
  });
  const restore = installWorkflowSandboxLoader(() => import("#compiled/run/index.js"));
  const session = await createSession(agent);
  try {
    await (await session.send("Run the workflow.")).result();
    expect(events).toEqual(["released", "continued"]);
  } finally {
    restore();
    await (await session.end()).result();
  }
});
