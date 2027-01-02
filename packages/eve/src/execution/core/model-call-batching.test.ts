import { describe, expect, it, vi } from "vitest";
import { runSlice } from "#execution/core/model-call-batching.js";
import type { HarnessSession, StepResult } from "#harness/types.js";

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

  it("stops batching once the slice has run past its wall-clock budget", async () => {
    const session: HarnessSession = {
      sessionId: "session",
      continuationToken: "session",
      history: [],
      compaction: {},
    };
    let clock = 0;
    const runStep = vi.fn(async (): Promise<StepResult> => {
      clock += 60_000;
      return { outcome: { kind: "continue" }, session };
    });
    const slice = await runSlice({
      initialInput: undefined,
      initialSession: session,
      maxSteps: 5,
      maxDurationMs: 60_000,
      now: () => clock,
      runStep,
    });
    expect(slice.stepsRun).toBe(1);
    expect(runStep).toHaveBeenCalledOnce();
  });

  it("keeps batching up to maxSteps while steps finish within the budget", async () => {
    const session: HarnessSession = {
      sessionId: "session",
      continuationToken: "session",
      history: [],
      compaction: {},
    };
    let clock = 0;
    const runStep = vi.fn(async (): Promise<StepResult> => {
      clock += 1_000;
      return { outcome: { kind: "continue" }, session };
    });
    const slice = await runSlice({
      initialInput: undefined,
      initialSession: session,
      maxSteps: 5,
      maxDurationMs: 60_000,
      now: () => clock,
      runStep,
    });
    expect(slice.stepsRun).toBe(5);
    expect(runStep).toHaveBeenCalledTimes(5);
  });
});
