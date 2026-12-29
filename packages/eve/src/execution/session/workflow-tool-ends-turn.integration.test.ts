import { describe, expect, it } from "vitest";

import { summarizeTurnEvents } from "#client/session-utils.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { captureSessionEvents, filterEventsByType } from "#testing/events.js";
import { deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import { createWorkflowToolRuntime } from "#testing/workflow-fixtures/workflow-tool-run-harness.js";

describe("a workflow tool's endsTurn", () => {
  it("settles the turn on the call's result, with no second model call and no reply", async () => {
    const outputs: unknown[] = [];
    const runtime = await createWorkflowToolRuntime({
      agentName: "workflow-tool-ends-turn-true",
      endsTurn: (output) => {
        outputs.push(output);
        return true;
      },
      execute: deployServiceWorkflow,
      toolName: "deploy_service",
    });
    const turn = await runtime.run(async () => {
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const handle = await hosted.createSession({
          adapter: { kind: "http" },
          auth: null,
          continuationToken: "http:workflow-tool-ends-turn-true",
          input: { message: 'Run deploy_service with service "api"' },
        });
        const stream = captureSessionEvents(handle.events);
        try {
          return await stream.nextTurn();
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

    expect(outputs).toEqual([expect.objectContaining({ plan: "plan:api" })]);
    expect(filterEventsByType(turn, "model.settled")).toHaveLength(1);
    expect(summarizeTurnEvents(turn).message).toBeUndefined();
  }, 60_000);
});
