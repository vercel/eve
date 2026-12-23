import { describe, expect, it } from "vitest";
import { pausedOnContinuations } from "#execution/session/pending-turn-state.js";
import { resolveSessionStepResult } from "#execution/session/turn-step-result.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";

const session: HarnessSession = {
  compaction: {},
  continuationToken: "http:test-session",
  history: [],
  sessionId: "test-session",
};

describe("pausedOnContinuations and resolveSessionStepResult", () => {
  it("preserves wakeAt and continuation hookTokens instead of parking idle", () => {
    const withHook = saveTransition(
      session,
      saveContinuations(sessionView(storedProjection(session.state), session.state), [
        {
          callId: "c-hook",
          detached: true,
          kind: "builtin-durable",
          onSteer: "keep",
          state: { toolName: "deploy" },
          task: {
            holdsTurn: true,
            taskId: "c-hook",
            taskKind: "tool",
            toolName: "deploy",
            waitingOn: "hook",
          },
          version: 1,
          waiting: { hookTokens: ["ext-hook-1"] },
        },
      ]),
    );
    expect(pausedOnContinuations(withHook, 9_000)).toEqual({
      hookTokens: ["ext-hook-1"],
      on: "continuations",
      wakeAt: 9_000,
    });
    expect(
      resolveSessionStepResult({ outcome: { kind: "waiting", wakeAt: 12_000 }, session }, {}),
    ).toMatchObject({
      action: "paused",
      on: "continuations",
      wakeAt: 12_000,
    });
    expect(
      resolveSessionStepResult(
        {
          outcome: {
            hold: { kind: "tasks", taskIds: ["bash-1"] },
            kind: "waiting",
            wakeAt: 15_000,
          },
          session,
        },
        {},
      ),
    ).toMatchObject({
      action: "paused",
      on: "tasks",
      taskIds: ["bash-1"],
      wakeAt: 15_000,
    });
  });
});
