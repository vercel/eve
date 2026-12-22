import type { ModelMessage, ToolCallPart } from "ai";
import { describe, expect, it } from "vitest";

import { createCoreAgent } from "#embed/core-agent.js";
import { runCoreStep } from "#execution/core/core-step.js";
import { approvalOpened } from "#harness/interaction-facts.js";
import { writeTurnState } from "#harness/session-machine/state.js";
import { createBatch } from "#harness/session-machine/suspended-steps.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { withOpenTurn, withPublished } from "#testing/session-machine.js";

const batchCall = (callId: string, toolName: string, input: unknown): ToolCallPart => ({
  input,
  toolCallId: callId,
  toolName,
  type: "tool-call",
});

const batchMessages = (calls: readonly ToolCallPart[]): ModelMessage[] => [
  { content: [...calls], role: "assistant" },
];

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
        harness: core.harness,
        input,
        now: () => {
          if (++reads > 100) throw new Error("The kernel did not stop dispatching the same work.");
          return 0;
        },
        resolveModel: core.resolveModel,
        session,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/removed-driver.*job-1/),
      name: "MissingContinuationDriverError",
    });
  });

  it("expires due open approvals before yielding to sibling runtime work without dropping remaining timers", async () => {
    const { model } = createScriptedModel([]);
    const core = createCoreAgent({ model });
    const openedAt = Date.parse("2026-01-01T00:00:00.000Z");
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    const first = {
      call: { callId: "refund-1", input: {}, toolName: "refund" },
      expiresAfterMs: 30_000,
      interactionId: "approval-refund-1",
      request: { kind: "approval" as const, prompt: "Approve first refund?" },
    };
    const second = {
      call: { callId: "refund-2", input: {}, toolName: "refund" },
      expiresAfterMs: 60_000,
      interactionId: "approval-refund-2",
      request: { kind: "approval" as const, prompt: "Approve second refund?" },
    };
    const base = withPublished(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-1" },
        key,
      ),
      [
        {
          data: {
            callId: "refund-1",
            capability: { kind: "tool", name: "refund" },
            owner: { runId: "test_turn-1_0" },
          },
          type: "call.requested",
        },
        {
          data: {
            callId: "refund-2",
            capability: { kind: "tool", name: "refund" },
            owner: { runId: "test_turn-1_0" },
          },
          type: "call.requested",
        },
        {
          data: {
            callId: "wait-1",
            capability: { kind: "control", name: TASK_WAIT_TOOL_NAME },
            owner: { runId: "test_turn-1_0" },
          },
          type: "call.requested",
        },
        approvalOpened(first),
        approvalOpened(second),
      ],
    );
    let session = writeTurnState(base, {
      batches: [
        createBatch({
          event: key,
          messages: batchMessages([
            batchCall("refund-1", "refund", {}),
            batchCall("refund-2", "refund", {}),
            batchCall("wait-1", TASK_WAIT_TOOL_NAME, {}),
          ]),
          requests: [first, second],
          tasks: [],
        }),
      ],
      remembered: {},
    });

    let clock = openedAt + 29_999;
    const early = await runCoreStep({
      harness: core.harness,
      now: () => clock,
      resolveModel: core.resolveModel,
      session,
    });
    expect(early.outcome).toEqual({
      hold: { kind: "request" },
      kind: "waiting",
      wakeAt: openedAt + 30_000,
    });
    session = early.session;

    clock = openedAt + 30_000;
    const firstExpired = await runCoreStep({
      harness: core.harness,
      now: () => clock,
      resolveModel: core.resolveModel,
      session,
    });
    expect(firstExpired.outcome).toEqual({
      hold: { kind: "request" },
      kind: "waiting",
      wakeAt: openedAt + 60_000,
    });
    const midway = storedProjection(firstExpired.session.state).view;
    expect(midway.interactions[first.interactionId]).toMatchObject({
      outcome: "expired",
      status: "settled",
    });
    expect(midway.calls["refund-1"]).toMatchObject({ outcome: "rejected", status: "settled" });
    expect(midway.interactions[second.interactionId]?.status).toBe("open");
    session = firstExpired.session;

    clock = openedAt + 60_000;
    const secondExpired = await runCoreStep({
      harness: core.harness,
      now: () => clock,
      resolveModel: core.resolveModel,
      session,
    });
    expect(secondExpired.outcome).toEqual({ kind: "idle" });
    const finished = storedProjection(secondExpired.session.state).view;
    expect(finished.interactions[second.interactionId]).toMatchObject({
      outcome: "expired",
      status: "settled",
    });
    expect(finished.calls["refund-2"]).toMatchObject({ outcome: "rejected", status: "settled" });
  });
});
