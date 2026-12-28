import { getWorkflowMetadata } from "@workflow/core";

import {
  cancelSessionTimeoutStep,
  startSessionTimeoutStep,
} from "#hosts/workflow/session/timeout-steps.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

import type { SessionTimeoutControl, SessionTimeoutInput } from "#execution/session/timeout.js";

export function createSessionTimeoutControl(
  input: SessionTimeoutInput,
): SessionTimeoutControl | undefined {
  const { deadline, retention, sessionId, timeoutMs } = input;
  if (timeoutMs === false) return undefined;
  let lastActivityAt =
    deadline !== undefined && Number.isFinite(deadline.getTime())
      ? deadline.getTime() - timeoutMs
      : Date.now();
  let active: { readonly runId: string } | undefined;
  let startup: Promise<void> | undefined;

  const arm = async (): Promise<void> => {
    startup ??= (async () => {
      active = await startSessionTimeoutStep({
        deadline: new Date(lastActivityAt + timeoutMs),
        ownerRunId: getWorkflowMetadata().workflowRunId,
        ...(retention !== undefined && { retention }),
        token: sessionCommandHookToken(sessionId),
      });
    })();
    await startup;
  };

  return {
    async dispose(): Promise<void> {
      try {
        await startup;
      } catch {}
      if (active === undefined) return;
      const current = active;
      active = undefined;
      await cancelSessionTimeoutStep({ runId: current.runId });
    },

    getState() {
      return {
        deadline: new Date(lastActivityAt + timeoutMs),
        timeoutMs,
      };
    },

    async handleTimerElapsed(): Promise<"expired" | "extended"> {
      if (Date.now() >= lastActivityAt + timeoutMs) return "expired";
      active = undefined;
      startup = undefined;
      await arm();
      return "extended";
    },

    recordActivity(): void {
      lastActivityAt = Date.now();
    },

    start: arm,
  };
}
