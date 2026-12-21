import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { pausedOnCalls, pausedOnContinuations } from "#execution/session/pending-turn-state.js";
import { resolveSessionStepResult } from "#execution/session/turn-step-result.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { withParkedStep } from "#testing/session-machine.js";
import type { HarnessSession } from "#harness/types.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";

const session: HarnessSession = {
  compaction: {},
  continuationToken: "http:test-session",
  history: [],
  sessionId: "test-session",
};

const waitCall: ModelMessage = {
  content: [
    { input: {}, toolCallId: "wait-call", toolName: TASK_WAIT_TOOL_NAME, type: "tool-call" },
  ],
  role: "assistant",
};

const deployRun: RuntimeWorkflowTaskRequest = {
  callId: "deploy-call",
  entry: { entryPoint: "execute" },
  input: { service: "api" },
  kind: "workflow-task",
  toolName: "deploy",
  workflowId: "workflow//./agent/tools/deploy//execute",
};

function parked(tasks: readonly RuntimeWorkflowTaskRequest[]): HarnessSession {
  return withParkedStep(session, {
    event: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
    messages: [waitCall],
    tasks,
  });
}

describe("pausedOnCalls", () => {
  it("waits on a task tool call without dispatching anything", () => {
    expect(pausedOnCalls(parked([]))).toMatchObject({
      callIds: ["wait-call"],
      dispatch: false,
      on: "calls",
    });
  });

  it("dispatches the workflow tool runs a batch holds beside its task tool calls", () => {
    expect(pausedOnCalls(parked([deployRun]))).toMatchObject({
      callIds: ["deploy-call", "wait-call"],
      dispatch: true,
      on: "calls",
    });
  });
});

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
