import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { captureSessionEvents } from "#testing/events.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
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

describe("idle sandbox stop on the hosted WorldActor runtime", () => {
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
        limits: { sessionTimeoutMs: false },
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
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const handle = await hosted.createSession({
          adapter: { kind: "http" },
          auth: ALICE,
          capabilities: { requestInput: true },
          input: { message: "Alice asks to prepare the api service." },
        });
        const stream = captureSessionEvents(handle.events);
        const events = () =>
          runtime.sandboxEvents
            .filter((event) => event.endsWith(`:${handle.sessionId}`))
            .map((event) => event.replace(`:${handle.sessionId}`, ""));
        try {
          await stream.nextTurn();
          await vi.waitFor(() => expect(events()).toEqual(["definition", "start", "idle"]), {
            timeout: 10_000,
          });
        } finally {
          stream.dispose();
          await hosted.dispatchSession({
            command: { deliveryId: "reset-1", kind: "reset" },
            sessionId: handle.sessionId,
          });
        }
      } finally {
        await hosted.close();
      }
    });
  }, 60_000);

  it("stops an opened sandbox once when the turn goes idle", async () => {
    const runtime = await createTestRuntime({
      agent: { limits: { sessionTimeoutMs: false }, name: "idle-stop-step-count-workflow" },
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
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const handle = await hosted.createSession({
          adapter: { kind: "http" },
          auth: ALICE,
          capabilities: { requestInput: true },
          input: { message: "Alice opens the project notes." },
        });
        const stream = captureSessionEvents(handle.events);
        const events = () =>
          runtime.sandboxEvents
            .filter((event) => event.endsWith(`:${handle.sessionId}`))
            .map((event) => event.replace(`:${handle.sessionId}`, ""));
        try {
          await stream.nextTurn();
          await vi.waitFor(() => expect(events()).toEqual(["definition", "start", "idle"]), {
            timeout: 10_000,
          });
          expect(events().filter((event) => event === "idle")).toHaveLength(1);
        } finally {
          stream.dispose();
          await hosted.dispatchSession({
            command: { deliveryId: "reset-1", kind: "reset" },
            sessionId: handle.sessionId,
          });
        }
      } finally {
        await hosted.close();
      }
    });
  }, 60_000);
});
