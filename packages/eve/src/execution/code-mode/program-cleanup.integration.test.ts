// @linux-only: in-memory workflow tool cancellation
import { expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createEmbeddedSession as createSession } from "#hosts/runtime/fenced-channel-runtime.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";
import { defineTool } from "#tools/definition.js";
import { workflow } from "#tools/provided/workflow.js";

it("cancels and drains an unfinished inline tool before continuing a cancelled workflow", async () => {
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const agent = await createAgent({
    name: "program-cleanup",
    instructions: "Process requests.",
    model: mockModel({
      modelId: "program-cleanup",
      respond(request) {
        if (request.lastUserMessage === "Continue.") {
          events.push("continued");
          return "Done";
        }
        return {
          toolCalls: [
            {
              name: "workflow",
              input: { js: "await tools.hold({});" },
            },
          ],
        };
      },
    }),
    tools: {
      workflow: workflow({ mode: "execute", tools: true }),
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
    const turn = await session.send("Run the workflow.");
    await started.promise;
    await session.cancel();
    await turn.result();
    await (await session.send("Continue.")).result();
    expect(events).toEqual(["released", "continued"]);
  } finally {
    restore();
    await (await session.end()).result();
  }
});
