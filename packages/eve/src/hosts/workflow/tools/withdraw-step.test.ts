import { HookNotFoundError } from "@workflow/errors";
import { describe, expect, it, vi } from "vitest";

import { resumeRoutedHook } from "#execution/hosts.js";
import { commitSessionStep } from "#execution/publish-session-events.js";
import { withdrawWorkflowToolRunQuestionStep } from "#hosts/workflow/tools/withdraw-step.js";
import { createTestSessionState } from "#testing/session-state.js";

vi.mock("#execution/hosts.js", async (importOriginal) => ({
  ...(await importOriginal()),
  resumeRoutedHook: vi.fn(),
}));

vi.mock("#execution/publish-session-events.js", async (importOriginal) => ({
  ...(await importOriginal()),
  commitSessionStep: vi.fn(
    async (target: { serializedContext: Record<string, unknown>; sessionState: unknown }) => ({
      cancelled: false,
      serializedContext: target.serializedContext,
      sessionState: target.sessionState,
    }),
  ),
}));

describe("withdrawWorkflowToolRunQuestionStep", () => {
  it("ignores HookNotFoundError when withdrawing a question from a retired workflow run", async () => {
    vi.mocked(resumeRoutedHook).mockRejectedValueOnce(new HookNotFoundError("tok-gone"));

    await expect(
      withdrawWorkflowToolRunQuestionStep({
        control: "tok-gone",
        requestId: "req-1",
        runId: "run-1",
        serializedContext: {},
        sessionState: createTestSessionState(),
        sessionWritable: new WritableStream(),
      }),
    ).resolves.toBeDefined();

    expect(commitSessionStep).toHaveBeenCalledTimes(1);
  });

  it("rethrows unexpected errors from resumeRoutedHook", async () => {
    vi.mocked(resumeRoutedHook).mockRejectedValueOnce(new Error("boom"));

    await expect(
      withdrawWorkflowToolRunQuestionStep({
        control: "tok-err",
        requestId: "req-2",
        runId: "run-2",
        serializedContext: {},
        sessionState: createTestSessionState(),
        sessionWritable: new WritableStream(),
      }),
    ).rejects.toThrow("boom");
  });
});
