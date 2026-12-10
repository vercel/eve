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
});
