import { beforeEach, describe, expect, it, vi } from "vitest";
import { EntityConflictError, HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import { isInboxToolResultFromRecordedWorkflowToolRun } from "#harness/workflow-tool-runs.js";
import { importConversation } from "./snapshot.js";
import type { PreparedLegacySession } from "./prepare-step.js";
import { completeLegacyDriverStep } from "./completion-step.js";
import { interruptLegacySessionStep } from "./interrupt-step.js";

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  children: vi.fn(),
  getWorld: vi.fn(),
  resume: vi.fn(),
  settle: vi.fn(),
}));
vi.mock("#internal/workflow/runtime.js", () => ({
  cancelRun: mocks.cancel,
  getWorld: mocks.getWorld,
  resumeHook: mocks.resume,
}));
vi.mock("#execution/terminate-child-sessions-step.js", () => ({
  terminateChildSessionsStep: mocks.children,
}));
vi.mock("#execution/settle-cancelled-turn-step.js", () => ({
  settleCancelledTurn: mocks.settle,
}));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getWorld.mockResolvedValue({});
});

function driverFixture() {
  const close = vi.fn();
  const session = {
    sessionId: "old",
    continuationToken: "",
    history: [],
    agent: { system: "old" },
  };
  return {
    close,
    completionToken: "old:completion",
    serializedContext: { "eve.sessionCallback": { url: "https://example.com/callback" } },
    ...importConversation(session),
    sessionWritable: new WritableStream<Uint8Array>({ close }),
  };
}

describe("original driver finalization", () => {
  it("closes the original stream and sends one historical completion with the original callback context", async () => {
    const { close, ...prepared } = driverFixture();
    const result = {
      output: "failed",
      isError: true,
      usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
    await completeLegacyDriverStep({ ...prepared, result });
    expect(close).toHaveBeenCalledOnce();
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith("old:completion", {
      kind: "turn-result",
      action: {
        kind: "done",
        ...result,
        serializedContext: prepared.serializedContext,
        sessionState: {
          ...prepared.sessionState,
          snapshot: {
            version: 1,
            session: { ...prepared.sessionState.snapshot.session, history: prepared.history },
          },
        },
      },
    });
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.resume.mock.invocationCallOrder[0]!,
    );
  });
  it("tolerates an already-finished original driver", async () => {
    const { close: _close, ...prepared } = driverFixture();
    mocks.resume.mockRejectedValue(new HookNotFoundError("old:completion"));
    await expect(
      completeLegacyDriverStep({ ...prepared, result: { output: "" } }),
    ).resolves.toBeUndefined();
    expect(mocks.resume).toHaveBeenCalledOnce();
  });
  it("surfaces uncertain completion writes for durable step retry", async () => {
    const { close: _close, ...prepared } = driverFixture();
    mocks.resume.mockRejectedValue(new Error("wake failed"));
    await expect(completeLegacyDriverStep({ ...prepared, result: { output: "" } })).rejects.toThrow(
      "wake failed",
    );
    expect(mocks.resume).toHaveBeenCalledOnce();
  });
});

function interruptFixture(turnId = ""): PreparedLegacySession {
  const session = {
    sessionId: "original",
    continuationToken: "",
    history: [],
    agent: { system: "old" },
    state: {
      "eve.harness.emission": { sessionStarted: true, turnId, sequence: 4, stepIndex: 2 },
      "eve.runtime.workflowToolRuns": [
        { callId: "call", toolName: "tool", runId: "tool-run", hookToken: "tool-hook" },
      ],
    },
  };
  return {
    originalSession: session,
    ...importConversation(session),
    serializedContext: {},
    sessionTimeoutMs: false,
    deploymentId: "new",
    input: {
      retention: undefined,
      completionToken: "old:completion",
      sessionWritable: new WritableStream(),
      serializedContext: {},
      sessionState: { sessionId: "original" },
      delivery: undefined,
      inputCommitted: false,
    },
  };
}

describe("legacy pending work", () => {
  it("cancels discoverable runs and leaves their late results without an owner", async () => {
    const prepared = interruptFixture();
    const result = await interruptLegacySessionStep(prepared);
    expect(mocks.children).toHaveBeenCalledOnce();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith({}, "tool-run", {
      cancelReason: "Session upgraded",
    });
    expect(result.sessionState.snapshot.session.state).not.toHaveProperty(
      "eve.runtime.workflowToolRuns",
    );
    expect(
      isInboxToolResultFromRecordedWorkflowToolRun(result.sessionState.snapshot.session.state, {
        kind: "tool-result",
        callId: "call",
        toolName: "tool",
        output: "late",
      }),
    ).toBe(false);
    expect(mocks.settle).not.toHaveBeenCalled();
  });
  it("discovers both pre-registry formats during conversation import", async () => {
    const prepared = interruptFixture();
    const originalSession = {
      ...prepared.originalSession,
      state: {
        "eve.runtime.workflowToolRuns": [{ runId: "waiting-old" }],
        "eve.tasks": { version: 2, tasks: [{ taskRunId: "task-old" }] },
      },
    };
    await interruptLegacySessionStep({ ...prepared, originalSession });
    expect(mocks.cancel.mock.calls.map((call) => call[1])).toEqual(["waiting-old", "task-old"]);
  });

  it("settles an open turn once after stopping its work", async () => {
    const prepared = interruptFixture("turn_4");
    mocks.settle.mockResolvedValue({ sessionState: prepared.sessionState, serializedContext: {} });
    await interruptLegacySessionStep(prepared);
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith({
      history: prepared.history,
      reportUsage: false,
      rerun: false,
      sessionWritable: prepared.input.sessionWritable,
      sessionState: prepared.sessionState,
      serializedContext: {},
    });
    expect(mocks.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settle.mock.invocationCallOrder[0]!,
    );
  });
  it("tolerates work that finished while the import was being prepared", async () => {
    mocks.cancel.mockRejectedValue(new EntityConflictError("already finished"));
    await expect(interruptLegacySessionStep(interruptFixture())).resolves.toBeDefined();
  });
});
