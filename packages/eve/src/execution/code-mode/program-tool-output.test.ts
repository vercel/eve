import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { codeModeHarness } from "#execution/code-mode/harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { defineInternalHarness, type SteerWorkDecision } from "#shared/harness-definition.js";
import { gate } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { toolOutput } from "#tools/model-output-builders.js";

installWorkflowSandboxModule(workflowSandboxModule);

const jobOutput = z.union([
  z.object({ status: z.literal("completed"), stdout: z.string() }).strict(),
  z.object({ pid: z.number(), status: z.literal("running"), stdout: z.string() }).strict(),
]);
type JobOutput = z.infer<typeof jobOutput>;

const textOutput = (output: unknown) =>
  toolOutput.text(
    typeof output === "object" && output !== null && "stdout" in output
      ? String((output as { stdout: unknown }).stdout)
      : String(output),
  );

describe("code-mode program calls to tools with an output schema", () => {
  it("returns the running output object when a call is promoted to a background task", async () => {
    const prompts: string[] = [];
    const longJob = defineResumableTool<Record<string, never>, { pid: number }, JobOutput>({
      canBackground: true,
      description: "Starts a long job.",
      detaches: true,
      inputSchema: z.object({}),
      onDetach: (state) => ({ receipt: "Still running.", state }),
      onSteer: "keep",
      outputSchema: jobOutput,
      resume: () => ({ done: { status: "completed", stdout: "done\n" } }),
      start: (_input, ctx) => ({
        detach: {
          receipt: `Started task ${ctx.callId}. Still running after 120s (pid 899).`,
          state: { pid: 899 },
          wait: { wakeAt: ctx.now() + 60_000 },
        },
        pendingOutput: { pid: 899, status: "running", stdout: "" },
      }),
      toModelOutput: textOutput,
    });
    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([createBackgroundTasksHarness(), codeModeHarness()]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-long",
                input: {
                  js: `
                    try {
                      const first = await tools.long_job({});
                      return { first };
                    } catch (error) {
                      return { error: String(error) };
                    }
                  `,
                },
                name: "workflow",
              },
            };
          }
          return "Done.";
        }).model,
        name: "cm-long-job",
        tools: { long_job: longJob },
      },
      storage: memory(),
    });

    await session.send("Run the long job.");
    const after = prompts[1] ?? "";
    expect(after).not.toContain("InvalidToolOutput");
    expect(after).toContain('"first":{"pid":899,"status":"running","stdout":""}');
  });

  it("returns the result object when a call yields to a message and completes later", async () => {
    const entered = gate();
    const prompts: string[] = [];
    const yieldingJob = defineResumableTool<Record<string, never>, { pid: number }, JobOutput>({
      canBackground: true,
      description: "Runs a job that yields when a message arrives.",
      detaches: true,
      inputSchema: z.object({}),
      onDetach: (state) => ({ receipt: "Still running.", state }),
      onSteer: "keep",
      outputSchema: jobOutput,
      resume: () => ({ done: { status: "completed", stdout: "st-1\n" } }),
      start: async (_input, ctx) => {
        entered.open();
        await new Promise<void>((resolve) => {
          if (ctx.yieldSignal?.aborted) return resolve();
          ctx.yieldSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          pendingOutput: { pid: 7, status: "running", stdout: "" },
          state: { pid: 7 },
          wait: { wakeAt: ctx.now() + 1_000 },
        };
      },
      toModelOutput: textOutput,
    });
    let clock = 1_000;
    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([
          createBackgroundTasksHarness(),
          codeModeHarness(),
          defineInternalHarness({ steerWork: (): SteerWorkDecision => "background" }),
        ]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-yield",
                input: {
                  js: `
                    try {
                      return { result: await tools.yielding_job({}) };
                    } catch (error) {
                      return { error: String(error) };
                    }
                  `,
                },
                name: "workflow",
              },
            };
          }
          return n === 2 ? "Answered steer." : "Program finished.";
        }).model,
        name: "cm-yield-job",
        tools: { yielding_job: yieldingJob },
      },
      now: () => clock,
      storage: memory(),
    });

    const first = session.send("Run the job.");
    await entered.wait;
    const steer = session.send("Quick steer.");
    await Promise.all([first, steer]);
    clock += 1_000;
    await session.wake();

    const all = prompts.join("\n");
    expect(all).not.toContain("InvalidToolOutput");
    expect(all).toContain(
      '{\\"result\\":{\\"status\\":\\"completed\\",\\"stdout\\":\\"st-1\\\\n\\"}}',
    );
  });
});
