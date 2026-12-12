import { beforeEach, describe, expect, it, vi } from "vitest";
import { HookConflictError } from "#compiled/@workflow/errors/index.js";

import { startStubPlaybackStep } from "./steps.js";

const {
  cancelRunMock,
  getHookByTokenMock,
  getWorldMock,
  hasRunEndedMock,
  startWorkflowOnCurrentDeploymentMock,
} = vi.hoisted(() => ({
  cancelRunMock: vi.fn(),
  getHookByTokenMock: vi.fn(),
  getWorldMock: vi.fn(),
  hasRunEndedMock: vi.fn(),
  startWorkflowOnCurrentDeploymentMock: vi.fn(),
}));

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  cancelRun: (...args: unknown[]) => cancelRunMock(...args),
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getRun: vi.fn(),
  getWorld: (...args: unknown[]) => getWorldMock(...args),
  resumeHook: vi.fn(),
}));

vi.mock("#hosts/workflow/runtime/workflow-runtime.js", () => ({
  hasRunEnded: (...args: unknown[]) => hasRunEndedMock(...args),
  startWorkflowOnCurrentDeployment: (...args: unknown[]) =>
    startWorkflowOnCurrentDeploymentMock(...args),
}));

describe("startStubPlaybackStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getWorldMock.mockResolvedValue({});
  });

  it("reuses the existing playback run idempotently on retry for the same session", async () => {
    startWorkflowOnCurrentDeploymentMock.mockRejectedValueOnce(new HookConflictError("stub-token"));
    getHookByTokenMock.mockResolvedValueOnce({
      runId: "wrun_playback_1",
      metadata: Promise.resolve({ sessionId: "sess_1" }),
    });

    const result = await startStubPlaybackStep({
      rules: [],
      sessionId: "sess_1",
      token: "stub-token",
    });

    expect(result).toEqual({ runId: "wrun_playback_1" });
    expect(cancelRunMock).not.toHaveBeenCalled();
    expect(startWorkflowOnCurrentDeploymentMock).toHaveBeenCalledTimes(1);
  });

  it("cancels an orphaned playback run when its previous owner session ended", async () => {
    startWorkflowOnCurrentDeploymentMock
      .mockRejectedValueOnce(new HookConflictError("stub-token"))
      .mockResolvedValueOnce({ runId: "wrun_playback_2" });
    getHookByTokenMock.mockResolvedValueOnce({
      runId: "wrun_playback_old",
      metadata: Promise.resolve({ sessionId: "sess_old" }),
    });
    hasRunEndedMock.mockResolvedValueOnce(true);

    const result = await startStubPlaybackStep({
      rules: [],
      sessionId: "sess_new",
      token: "stub-token",
    });

    expect(result).toEqual({ runId: "wrun_playback_2" });
    expect(cancelRunMock).toHaveBeenCalledWith(
      {},
      "wrun_playback_old",
      expect.objectContaining({ cancelReason: expect.any(String) }),
    );
  });

  it("rethrows HookConflictError when an active different session owns the token", async () => {
    const conflict = new HookConflictError("stub-token");
    startWorkflowOnCurrentDeploymentMock.mockRejectedValueOnce(conflict);
    getHookByTokenMock.mockResolvedValueOnce({
      runId: "wrun_playback_other",
      metadata: Promise.resolve({ sessionId: "sess_other" }),
    });
    hasRunEndedMock.mockResolvedValueOnce(false);

    await expect(
      startStubPlaybackStep({
        rules: [],
        sessionId: "sess_new",
        token: "stub-token",
      }),
    ).rejects.toBe(conflict);
    expect(cancelRunMock).not.toHaveBeenCalled();
  });
});
