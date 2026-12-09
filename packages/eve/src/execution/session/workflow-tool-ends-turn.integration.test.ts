import { describe, expect, it } from "vitest";

import { summarizeTurnEvents } from "#client/session-utils.js";
import { workflowEntry } from "#execution/session/entry.js";
import { captureTurnEvents, filterEventsByType } from "#internal/testing/events.js";
import { deployServiceWorkflow } from "#internal/testing/workflow-tool-fixtures.js";
import {
  buildWorkflowToolSerializedContext,
  createWorkflowToolRuntime,
} from "#internal/testing/workflow-tool-run-harness.js";
import { startSessionOwner } from "#internal/testing/workflow-test-helpers.js";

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
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: { message: 'Run deploy_service with service "api"' },
          serializedContext: buildWorkflowToolSerializedContext({
            continuationToken: "http:workflow-tool-ends-turn-true",
          }),
        },
      ]);
      const stream = captureTurnEvents(run);
      try {
        return await stream.nextTurn();
      } finally {
        stream.dispose();
        await run.cancel().catch(() => {});
      }
    });

    expect(outputs).toEqual([expect.objectContaining({ plan: "plan:api" })]);
    expect(filterEventsByType(turn, "model.settled")).toHaveLength(1);
    expect(summarizeTurnEvents(turn).message).toBeUndefined();
  }, 60_000);
});
