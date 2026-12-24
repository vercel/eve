import { describe, expect, it, vi } from "vitest";
import { canContinueModelCallBatch, runSlice } from "#execution/core/model-call-batching.js";
import { writeTurnState } from "#harness/session-machine/state.js";
import { SESSION_PROJECTION_STATE_KEY } from "#harness/session-machine/view.js";
import type { HarnessSession, StepResult } from "#harness/types.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { foldLines } from "#protocol/session-projection/fold.js";

describe("model call batching and steering", () => {
  it("checkpoints a completed tool result instead of starting another model call with pending steering", async () => {
    const steering = new AbortController();
    const session: HarnessSession = {
      sessionId: "session",
      continuationToken: "session",
      history: [],
      compaction: {},
    };
    const completed: StepResult = {
      outcome: { kind: "continue" },
      session: {
        ...session,
        history: [
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "saved",
                toolName: "save",
                output: { type: "text", value: "saved once" },
              },
            ],
          },
        ],
      },
    };
    const runStep = vi.fn(async () => {
      steering.abort();
      return completed;
    });
    const slice = await runSlice({
      initialInput: undefined,
      initialSession: session,
      maxSteps: 4,
      steeringSignal: steering.signal,
      runStep,
    });
    expect(slice).toEqual({ ...completed, stepsRun: 1 });
    expect(runStep).toHaveBeenCalledOnce();
  });

  it("stops batching at an open person wait even when a steering message is queued in state", () => {
    const projection = initialSessionProjection();
    foldLines(
      projection.view,
      [
        {
          at: "2026-12-23T00:00:00Z",
          facts: [
            { data: { sessionId: "session" }, type: "session.started" },
            { data: { sequence: 1, turnId: "turn_1" }, type: "turn.started" },
            {
              data: {
                interactionId: "ask-1",
                request: { kind: "approval", options: [], prompt: "Approve?" },
                subject: { turnId: "turn_1" },
              },
              type: "interaction.opened",
            },
          ],
        },
      ],
      0,
    );
    const state = {
      ...(writeTurnState(
        { state: undefined },
        {
          batches: [],
          queued: { deliveries: [], message: "steer now" },
          remembered: {},
        },
      ).state ?? {}),
      [SESSION_PROJECTION_STATE_KEY]: projection,
    };
    const result: StepResult = {
      outcome: { kind: "continue" },
      session: {
        compaction: {},
        continuationToken: "session",
        history: [],
        sessionId: "session",
        state,
      },
    };

    expect(
      canContinueModelCallBatch({
        lastCall: false,
        projection,
        result,
      }),
    ).toBe(false);
  });
});
