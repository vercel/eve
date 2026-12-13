import { afterEach, describe, expect, it, vi } from "vitest";

import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";
import { startFailureResult, startWorkflowTask } from "./start.js";
import { registerWorkflowToolRun } from "#execution/core/workflow-tool-runs.js";
import type { WorkflowToolRunInput } from "./types.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";

vi.mock("#hosts/workflow/runtime/workflow-runtime.js", () => ({
  startWorkflowOnCurrentDeployment: vi.fn(),
}));
vi.mock("#hosts/workflow/runtime/workflow-references.js", () => ({
  workflowToolRunWorkflowReference: { workflowId: "workflow//eve//workflowToolRunWorkflow" },
}));

const input: Omit<WorkflowToolRunInput, "hookToken"> = {
  agentContext: {} as AgentSessionContext,
  callId: "call-1",
  entry: { entryPoint: "execute" },
  input: { service: "api" },
  owner: { inbox: "owner-inbox" },
  session: {
    auth: { current: null, initiator: null },
    id: "session-1",
    turn: { id: "turn-1", sequence: 0 },
  },
  stepIndex: 0,
  toolName: "deploy",
  workflowId: "workflow//test//deploy",
};

describe("startWorkflowToolRun", () => {
  afterEach(() => vi.resetAllMocks());

  it("starts repeated calls independently and returns each run's cancellation address", async () => {
    const start = vi.mocked(startWorkflowOnCurrentDeployment);
    start
      .mockResolvedValueOnce({ runId: "run-1" } as never)
      .mockResolvedValueOnce({ runId: "run-2" } as never);

    const first = await startWorkflowToolRun(input);
    const second = await startWorkflowToolRun(input);

    expect(first.runId).toBe("run-1");
    expect(second.runId).toBe("run-2");
    expect(first.hookToken).toBeTruthy();
    expect(second.hookToken).not.toBe(first.hookToken);
    for (const [index, address] of [first, second].entries()) {
      expect(start).toHaveBeenNthCalledWith(index + 1, workflowToolRunWorkflowReference, [
        { ...input, hookToken: address.hookToken },
      ]);
    }
  });

  it("uses a new token after an ambiguous start failure", async () => {
    const start = vi.mocked(startWorkflowOnCurrentDeployment);
    const failure = new Error("start response lost");
    start.mockRejectedValueOnce(failure).mockResolvedValueOnce({ runId: "retry-run" } as never);

    await expect(startWorkflowToolRun(input)).rejects.toBe(failure);
    const retried = await startWorkflowToolRun(input);
    const firstInput = start.mock.calls[0]![1][0] as WorkflowToolRunInput;

    expect(retried.runId).toBe("retry-run");
    expect(retried.hookToken).not.toBe(firstInput.hookToken);
  });
});

describe("startFailureResult", () => {
  it("keeps the name of the error the start threw", () => {
    const error = Object.assign(new Error("no capacity"), { name: "CapacityError" });

    expect(
      startFailureResult(
        { callId: "call-1", toolName: "deploy" } as Parameters<typeof startFailureResult>[0],
        error,
      ),
    ).toEqual({
      callId: "call-1",
      errorName: "CapacityError",
      isError: true,
      kind: "tool-result",
      output: "no capacity",
      toolName: "deploy",
    });
  });
});

describe("startWorkflowTask", () => {
  afterEach(() => vi.resetAllMocks());

  const base: HarnessSessionBase = {
    compaction: {},
    continuationToken: "cont-1",
    sessionId: "session-1",
  };

  const call = (
    startRun: ReturnType<typeof vi.fn>,
    overrides: { readonly callId: string; readonly session: HarnessSessionBase },
  ) =>
    startWorkflowTask({
      agentContext: {} as AgentSessionContext,
      auth: { current: null, initiator: null },
      batchEvent: { sequence: 0, stepIndex: 0, turnId: "turn-1" },
      owner: { inbox: "owner-inbox" },
      parentSession: undefined,
      session: overrides.session,
      startRun: startRun as never,
      task: { callId: overrides.callId, toolName: "deploy" } as never,
    });

  it("reuses an already-registered workflow tool run instead of starting another", async () => {
    const startRun = vi.fn().mockResolvedValue({ runId: "fresh-run", hookToken: "fresh-token" });
    const registered = registerWorkflowToolRun(base, {
      callId: "call-1",
      origin: { turnId: "turn-1", stepIndex: 0 },
      address: { runId: "existing-run", hookToken: "existing-token" },
      toolName: "deploy",
    });
    const result = await call(startRun, { callId: "call-1", session: registered });

    expect(startRun).not.toHaveBeenCalled();
    expect(result.session).toBe(registered);
  });

  it("starts a run when no run is registered for the call", async () => {
    const startRun = vi.fn().mockResolvedValue({ runId: "fresh-run", hookToken: "fresh-token" });
    const result = await call(startRun, { callId: "call-2", session: base });

    expect(startRun).toHaveBeenCalledTimes(1);
    expect(result.session.state).toBeDefined();
  });
});
