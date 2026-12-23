import { createHook, getWorkflowMetadata, sleep, type Hook } from "@workflow/core";
import {
  cancelAgentSessionTurnStep,
  createRemoteReplyTokenStep,
  endAgentSessionsStep,
  getAgentSessionStatusStep,
  openAgentSessionStep,
  sendAgentSessionMessageStep,
  stopLateAgentSessionStep,
} from "#hosts/workflow/agent-sessions/steps.js";
import { disposeHook, isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import type { RunHook, RunHost } from "#execution/run-host.js";
import { resumeHookStep } from "#hosts/workflow/tools/resume-hook-step.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";

export const workflowRunHost: RunHost = {
  runId: () => getWorkflowMetadata().workflowRunId,
  createHook: <T>(token?: string) =>
    runHookOf(createHook<T>(token === undefined ? undefined : { token })),
  createRemoteReplyHook: async <T>() =>
    runHookOf(createHook<T>({ token: await createRemoteReplyTokenStep() })),
  sleep: (ms) => sleep(ms),
  resumeHook: (token, payload, options) => resumeHookStep(token, payload, options),
  agentSessions: {
    cancelTurn: cancelAgentSessionTurnStep,
    end: endAgentSessionsStep,
    open: openAgentSessionStep,
    send: sendAgentSessionMessageStep,
    status: getAgentSessionStatusStep,
    stopLate: stopLateAgentSessionStep,
  },
  toolStubs: workflowToolStubs,
};

function runHookOf<T>(hook: Hook<T>): RunHook<T> {
  return {
    token: hook.token,
    [Symbol.asyncIterator]: () => hook[Symbol.asyncIterator](),
    dispose: () => disposeHook(hook),
    claim: () =>
      hook.getConflict().then(
        (conflict) => conflict === null,
        (error: unknown) => {
          if (isHookConflictError(error)) return false;
          throw error;
        },
      ),
  };
}
