import { getWorkflowMetadata, sleep } from "#compiled/@workflow/core/index.js";

import {
  cancelSessionTimeoutStep,
  startSessionTimeoutStep,
} from "#hosts/workflow/session/timeout-steps.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

import type { SessionTimeoutControl, SessionTimeoutInput } from "#execution/session/timeout.js";

const SESSION_TIMEOUT_ARM_GRACE_MS = 60_000;

export function createSessionTimeoutControl(
  input: SessionTimeoutInput,
): SessionTimeoutControl | undefined {
  const { sessionId, timeoutMs } = input;
  if (timeoutMs === false) return undefined;
  let lastActivityAt =
    input.deadline === undefined ? Date.now() : input.deadline.getTime() - timeoutMs;
  let active: { readonly runId: string } | undefined;
  let startup: Promise<void> | undefined;
  let disposed = false;
  let cancelGrace: (() => void) | undefined;

  const arm = async (immediate = false): Promise<void> => {
    if (disposed) return;
    startup ??= (async () => {
      const remainingMs = lastActivityAt + timeoutMs - Date.now();
      if (!immediate && remainingMs > SESSION_TIMEOUT_ARM_GRACE_MS) {
        const graceCancelled = new Promise<void>((resolve) => {
          cancelGrace = resolve;
        });
        await Promise.race([
          sleep(new Date(Date.now() + SESSION_TIMEOUT_ARM_GRACE_MS)),
          graceCancelled,
        ]);
        cancelGrace = undefined;
        if (disposed) return;
      }
      active = await startSessionTimeoutStep({
        deadline: new Date(lastActivityAt + timeoutMs),
        ownerRunId: getWorkflowMetadata().workflowRunId,
        token: sessionCommandHookToken(sessionId),
      });
    })();
    await startup;
  };

  return {
    getDeadline(): Date {
      return new Date(lastActivityAt + timeoutMs);
    },

    async dispose(): Promise<void> {
      disposed = true;
      cancelGrace?.();
      cancelGrace = undefined;
      try {
        await startup;
      } catch {}
      if (active === undefined) return;
      const current = active;
      active = undefined;
      await cancelSessionTimeoutStep({ runId: current.runId });
    },

    async handleTimerElapsed(): Promise<"expired" | "extended"> {
      if (Date.now() >= lastActivityAt + timeoutMs) return "expired";
      active = undefined;
      startup = undefined;
      await arm(true);
      return "extended";
    },

    recordActivity(): void {
      lastActivityAt = Date.now();
    },

    start: () => arm(false),
  };
}
