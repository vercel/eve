import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelSessionTimeoutStep,
  signalSessionTimeoutStep,
  startSessionTimeoutStep,
} from "#hosts/workflow/session/timeout-steps.js";
import { sessionTimeoutWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { HookNotFoundError } from "@workflow/errors";

const cancelRunMock = vi.fn();
const getHookByTokenMock = vi.fn();
const getWorldMock = vi.fn();
const resumeHookMock = vi.fn();
const startMock = vi.fn();

vi.mock("@workflow/core/runtime", () => ({
  cancelRun: (...args: unknown[]) => cancelRunMock(...args),
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getWorld: (...args: unknown[]) => getWorldMock(...args),
  resumeHook: (...args: unknown[]) => resumeHookMock(...args),
  start: (...args: unknown[]) => startMock(...args),
}));

const TIMEOUT_HOOK = {
  metadata: { sessionId: "session-1" },
  runId: "session-1",
  token: "session-1:session-timeout",
};

function singleDeploymentWorld(ownerEveVersion = resolveInstalledPackageInfo().version) {
  return {
    getDeploymentId: async () => "dpl_current",
    runs: {
      get: async (runId: string) => ({ attributes: { "$eve.version": ownerEveVersion }, runId }),
    },
  };
}

beforeEach(() => {
  vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "");
  getHookByTokenMock.mockImplementation(async (token: string) => {
    if (!token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
    return { runId: "session-1", specVersion: 6, token };
  });
  getWorldMock.mockResolvedValue(singleDeploymentWorld());
});

afterEach(() => {
  cancelRunMock.mockReset();
  getHookByTokenMock.mockReset();
  getWorldMock.mockReset();
  resumeHookMock.mockReset();
  startMock.mockReset();
  vi.unstubAllEnvs();
});

describe("session timeout steps", () => {
  it("starts the durable timer workflow", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    startMock.mockResolvedValue({ runId: "timer-run" });
    const input = {
      deadline: new Date("2026-02-01T00:00:00.000Z"),
      ownerRunId: "session-1",
      token: "session-1:session-timeout",
    };

    await expect(startSessionTimeoutStep(input)).resolves.toEqual({ runId: "timer-run" });
    expect(startMock).toHaveBeenCalledWith(sessionTimeoutWorkflowReference, [input], {
      allowReservedAttributes: true,
      allowSpeculativeDecisions: true,
      attributes: { "$eve.version": resolveInstalledPackageInfo().version },
      deploymentId: "dpl_current",
    });
  });

  it.each([0, "default"] as const)(
    "forwards retention=%j as experimental_retention without passing it to the timer workflow",
    async (retention) => {
      startMock.mockResolvedValue({ runId: "timer-run" });
      const workflowInput = {
        deadline: new Date("2026-02-01T00:00:00.000Z"),
        ownerRunId: "session-1",
        token: "session-1:session-timeout",
      };

      await expect(startSessionTimeoutStep({ ...workflowInput, retention })).resolves.toEqual({
        runId: "timer-run",
      });
      expect(startMock).toHaveBeenCalledWith(sessionTimeoutWorkflowReference, [workflowInput], {
        allowReservedAttributes: true,
        allowSpeculativeDecisions: true,
        attributes: { "$eve.version": resolveInstalledPackageInfo().version },
        deploymentId: "dpl_current",
        experimental_retention: retention,
      });
    },
  );

  it("signals the owning session hook", async () => {
    resumeHookMock.mockResolvedValue({ runId: "session-1" });

    await signalSessionTimeoutStep({ ownerRunId: "session-1", token: "session-1:session-timeout" });

    expect(resumeHookMock).toHaveBeenCalledWith(`eve:inbox:v1:${TIMEOUT_HOOK.token}`, {
      kind: "session-timeout",
      ownerRunId: "session-1",
    });
  });

  it("drops a signal to a stranded owner without delivering it", async () => {
    getWorldMock.mockResolvedValue(singleDeploymentWorld("0.0.1"));
    getHookByTokenMock.mockImplementation(async (token: string) => {
      if (!token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
      return { runId: "stranded-owner", specVersion: 6, token };
    });

    await expect(
      signalSessionTimeoutStep({ ownerRunId: "session-1", token: "session-1:session-timeout" }),
    ).resolves.toBeUndefined();
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("ignores a signal after the owning session is gone", async () => {
    const { HookNotFoundError } = await import("@workflow/errors");
    resumeHookMock.mockRejectedValue(new HookNotFoundError("session-1:session-timeout"));

    await expect(
      signalSessionTimeoutStep({ ownerRunId: "session-1", token: "session-1:session-timeout" }),
    ).resolves.toBeUndefined();
  });

  it("cancels a timer that is no longer needed", async () => {
    const world = {};
    getWorldMock.mockResolvedValue(world);
    cancelRunMock.mockResolvedValue(undefined);

    await cancelSessionTimeoutStep({ runId: "timer-run" });

    expect(cancelRunMock).toHaveBeenCalledWith(world, "timer-run", {
      cancelReason: "Session ended before its timeout",
    });
  });

  it("ignores a timer that already reached a terminal state", async () => {
    const { RunExpiredError } = await import("@workflow/errors");
    getWorldMock.mockResolvedValue({});
    cancelRunMock.mockRejectedValue(
      new Error("Failed to cancel timer", {
        cause: new RunExpiredError("timer already completed"),
      }),
    );

    await expect(cancelSessionTimeoutStep({ runId: "timer-run" })).resolves.toBeUndefined();
  });

  it("propagates unexpected timeout runtime failures", async () => {
    const signalFailure = new Error("resume failed");
    resumeHookMock.mockRejectedValue(signalFailure);
    await expect(
      signalSessionTimeoutStep({ ownerRunId: "session-1", token: "session-1:session-timeout" }),
    ).rejects.toBe(signalFailure);

    const cancelFailure = new Error("cancel failed");
    getWorldMock.mockResolvedValue({});
    cancelRunMock.mockRejectedValue(cancelFailure);
    await expect(cancelSessionTimeoutStep({ runId: "timer-run" })).rejects.toBe(cancelFailure);
  });
});
