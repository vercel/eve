import { HookNotFoundError } from "@workflow/errors";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";
import { getHookByToken } from "#hosts/workflow/runtime/runtime.js";
import { startWorkflowOnCurrentDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { workflowToolRunHookToken } from "./start.js";
import type { WorkflowToolRunInput } from "./types.js";

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getHookByToken: vi.fn(),
}));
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

  it("uses deterministic hook tokens for execute and task runs", () => {
    expect(workflowToolRunHookToken(input)).toBe("eve:wf-call:session-1:turn-1:call-1");
    expect(
      workflowToolRunHookToken({ ...input, entry: { entryPoint: "task", taskId: "deploy-abc" } }),
    ).toBe("eve:task:session-1:deploy-abc");
  });

  it("starts a workflow run with the deterministic hook token when not already claimed", async () => {
    vi.mocked(getHookByToken).mockRejectedValueOnce(new HookNotFoundError("not-found"));
    vi.mocked(startWorkflowOnCurrentDeployment).mockResolvedValueOnce({ runId: "run-1" } as never);

    const started = await startWorkflowToolRun(input);

    expect(started).toEqual({
      hookToken: "eve:wf-call:session-1:turn-1:call-1",
      runId: "run-1",
    });
    expect(startWorkflowOnCurrentDeployment).toHaveBeenCalledWith(
      workflowToolRunWorkflowReference,
      [{ ...input, hookToken: "eve:wf-call:session-1:turn-1:call-1" }],
    );
  });

  it("returns the existing runId without starting a duplicate run on step retry", async () => {
    vi.mocked(getHookByToken).mockResolvedValueOnce({
      runId: "existing-run-1",
      token: "eve:wf-call:session-1:turn-1:call-1",
    } as never);

    const started = await startWorkflowToolRun(input);

    expect(started).toEqual({
      hookToken: "eve:wf-call:session-1:turn-1:call-1",
      runId: "existing-run-1",
    });
    expect(startWorkflowOnCurrentDeployment).not.toHaveBeenCalled();
  });

  it.each([0, "default"] as const)(
    "forwards retention=%j as experimental_retention without altering the workflow payload",
    async (retention) => {
      vi.mocked(getHookByToken).mockRejectedValueOnce(new HookNotFoundError("not-found"));
      const start = vi.mocked(startWorkflowOnCurrentDeployment);
      start.mockResolvedValueOnce({ runId: "run-retained" } as never);

      const address = await startWorkflowToolRun(input, { retention });

      expect(start).toHaveBeenCalledExactlyOnceWith(
        workflowToolRunWorkflowReference,
        [{ ...input, hookToken: address.hookToken }],
        { experimental_retention: retention },
      );
    },
  );
});
