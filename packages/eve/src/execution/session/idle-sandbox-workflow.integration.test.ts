import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { sandboxPrepareWorkflow } from "#testing/workflow-tool-fixtures.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

function scriptedAgent(script: (prompt: string) => StreamResult) {
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) => script(JSON.stringify(prompt)),
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
  return {
    definition: defineAgent({
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
    }),
  };
}

async function stopStepCount(runId: string): Promise<number> {
  const steps = await (await getWorld()).steps.list({ runId });
  return steps.data.filter((step) => step.stepName.endsWith("//stopIdleSessionSandboxStep")).length;
}

describe("idle sandbox stop on the workflow host", () => {
  it("stops a sandbox that only a workflow tool run opened", async () => {
    const runtime = await createTestRuntime({
      agent: {
        ...scriptedAgent((prompt) =>
          prompt.includes('"role":"tool"')
            ? textStreamResult("The service is prepared.")
            : toolCallsStreamResult([
                {
                  input: JSON.stringify({ service: "api" }),
                  toolCallId: "call_prepare",
                  toolName: "prepare",
                },
              ]),
        ),
        name: "idle-workflow-tool-workflow",
      },
      sandboxIdle: { idleTimeoutMs: 0 },
      tools: {
        prepare: defineWorkflowTool({
          description: "Prepare a service in the sandbox.",
          execute: sandboxPrepareWorkflow,
          inputSchema: {},
        }),
      },
    });
    await runtime.run(async () => {
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          sessionTimeoutMs: false,
          input: { message: "Alice asks to prepare the api service." },
          serializedContext: {
            ...buildSerializedContext({ auth: ALICE, channelKind: "http" }),
            "eve.capabilities": { requestInput: true },
          },
        },
      ]);
      const stream = captureTurnEvents(run);
      const events = () =>
        runtime.sandboxEvents
          .filter((event) => event.endsWith(`:${run.runId}`))
          .map((event) => event.replace(`:${run.runId}`, ""));
      try {
        await stream.nextTurn();
        await vi.waitFor(() => expect(events()).toEqual(["definition", "start", "idle"]), {
          timeout: 10_000,
        });
      } finally {
        stream.dispose();
        await run.cancel().catch(() => undefined);
      }
    });
  }, 60_000);

  it("records stopIdleSessionSandboxStep on the workflow host when an opened sandbox goes idle", async () => {
    const runtime = await createTestRuntime({
      agent: { name: "idle-stop-step-count-workflow" },
      hooks: {
        sandbox: defineHook({
          events: {
            async "turn.started"(_event, ctx) {
              await ctx.getSandbox();
            },
          },
        }),
      },
      sandboxIdle: { idleTimeoutMs: 0 },
    });
    await runtime.run(async () => {
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          sessionTimeoutMs: false,
          input: { message: "Alice opens the project notes." },
          serializedContext: {
            ...buildSerializedContext({ auth: ALICE, channelKind: "http" }),
            "eve.capabilities": { requestInput: true },
          },
        },
      ]);
      const stream = captureTurnEvents(run);
      const events = () =>
        runtime.sandboxEvents
          .filter((event) => event.endsWith(`:${run.runId}`))
          .map((event) => event.replace(`:${run.runId}`, ""));
      try {
        await stream.nextTurn();
        await vi.waitFor(() => expect(events()).toEqual(["definition", "start", "idle"]), {
          timeout: 10_000,
        });
        expect(await stopStepCount(run.runId)).toBe(1);
      } finally {
        stream.dispose();
        await run.cancel().catch(() => undefined);
      }
    });
  }, 60_000);
});
