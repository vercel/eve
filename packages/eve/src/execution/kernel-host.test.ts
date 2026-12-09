import { describe, expect, it } from "vitest";

import { createCoreAgent } from "#embed/core-agent.js";
import { runCoreStep } from "#execution/core-step.js";
import { writeTurnState } from "#harness/session-machine/state.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { withOpenTurn } from "#internal/testing/session-machine.js";

describe("kernel continuation dispatch", () => {
  it.each([
    { action: "cancel", input: { message: "Stop the pending job" } },
    { action: "resume", input: undefined },
  ])("reports a missing driver when asked to $action persisted work", async ({ input }) => {
    const { model } = createScriptedModel([]);
    const core = createCoreAgent({ model });
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    const session = writeTurnState(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-1" },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            work: {
              "job-1": {
                call: { input: {}, toolName: "job" },
                phase: {
                  driver: { kind: "removed-driver", onSteer: "cancel", state: {}, version: 1 },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        remembered: {},
      },
    );
    let reads = 0;
    await expect(
      runCoreStep({
        agent: core.agent,
        input,
        now: () => {
          if (++reads > 100) throw new Error("The kernel did not stop dispatching the same work.");
          return 0;
        },
        resolveModel: core.resolveModel,
        session,
        tools: core.tools,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/removed-driver.*job-1/),
      name: "MissingContinuationDriverError",
    });
  });
});
