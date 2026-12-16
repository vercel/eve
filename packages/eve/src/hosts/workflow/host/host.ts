import { getStepMetadata, getWorkflowMetadata } from "#compiled/@workflow/core/index.js";
import { RunExpiredError } from "#compiled/@workflow/errors/index.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { resolveSessionStreamVersion } from "#execution/eve-workflow-attributes.js";
import { installDurableHost, type DurableHost } from "#execution/hosts.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import type { SessionLineStore, SessionStreamTerminalState } from "#shared/session-line-store.js";
import { isRunNotFound } from "#shared/run-errors.js";
import { resumeSignInCallback } from "#hosts/workflow/session-inbox/owner.js";
import { resumeSessionInbox } from "#hosts/workflow/session-inbox/resume.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import {
  deliverSubscriptionEvent,
  emitSubscriptionEvent,
  findSubscriptionOwner,
  retireSubscriptionOwner,
  startSubscriptionOwner,
} from "#hosts/workflow/subscriptions/owner.js";
import { cancelRun, getRun, getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";

function terminalStateOf(run: {
  readonly status: string;
  readonly completedAt?: Date;
  readonly updatedAt?: Date;
}): SessionStreamTerminalState | undefined {
  if (run.status !== "failed" && run.status !== "cancelled") return undefined;
  const at = (run.completedAt ?? run.updatedAt)?.toISOString();
  return {
    ...(at !== undefined && { at }),
    status: run.status,
  };
}

async function readReadableRun(sessionId: string) {
  const world = await getWorld();
  const run = await world.runs.get(sessionId, { resolveData: "none" });
  if (run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now()) {
    throw new RunExpiredError(
      "Session history is no longer available.",
      sessionId,
      run.status,
      run.expiredAt,
    );
  }
  return run;
}

const workflowLineStore: SessionLineStore = {
  readable: (sessionId, startIndex) => getRun(sessionId).getReadable({ startIndex }),
  async tail(sessionId) {
    return (await workflowLineStore.tailInfo!(sessionId)).tailIndex;
  },
  async tailInfo(sessionId) {
    const readable = getRun(sessionId).getReadable();
    try {
      const [run, tailIndex] = await Promise.all([
        readReadableRun(sessionId),
        readable.getTailIndex(),
      ]);
      const terminalState = terminalStateOf(run);
      return {
        streamVersion: resolveSessionStreamVersion(run.attributes),
        tailIndex,
        ...(terminalState !== undefined && { terminalState }),
      };
    } finally {
      await readable.cancel().catch(() => {});
    }
  },
  async terminalState(sessionId) {
    try {
      return terminalStateOf(await readReadableRun(sessionId));
    } catch (error) {
      if (isRunNotFound(error)) return undefined;
      throw error;
    }
  },
  async assertReadable(sessionId) {
    return terminalStateOf(await readReadableRun(sessionId));
  },
  async streamVersion(sessionId) {
    return resolveSessionStreamVersion((await readReadableRun(sessionId)).attributes);
  },
};

export const workflowHost: DurableHost = {
  name: "workflow",
  deliver: async (to, payload) => {
    if ("hook" in to) await resumeHook(to.hook, payload);
    else if ("session" in to) await resumeSessionInbox(to.session, payload as DeliverHookPayload);
    else await resumeSignInCallback(to.signIn, payload as AuthorizationCallbackPayload);
  },
  runStatus: async (runId) => await getRun(runId).status,
  cancelRun: async (runId, reason) => {
    await cancelRun(await getWorld(), runId, { cancelReason: reason });
  },
  lineStore: workflowLineStore,
  createRuntime: (input) => createWorkflowRuntime(input),
  subscriptions: {
    start: (binding, bundle, signal) => startSubscriptionOwner(binding, bundle, signal),
    find: (bindingId) => findSubscriptionOwner(bindingId),
    retire: (bindingId) => retireSubscriptionOwner(bindingId),
    emit: (channelName, keys, occurrence, source) =>
      emitSubscriptionEvent(channelName, keys, occurrence, source),
    deliver: (bindingId, from, occurrence, source) =>
      deliverSubscriptionEvent(bindingId, from, occurrence, source),
  },
  callbackBaseUrl() {
    try {
      const { url } = getWorkflowMetadata();
      return typeof url === "string" ? resolveWorkflowCallbackBaseUrl(url) : undefined;
    } catch (error) {
      if (error instanceof Error && error.name === "NotInWorkflowOrStepContextError") {
        return undefined;
      }
      throw error;
    }
  },
  stepAttempt() {
    try {
      return getStepMetadata().attempt;
    } catch (error) {
      if (error instanceof Error && error.name === "NotInStepContextError") return undefined;
      throw error;
    }
  },
};

export function installWorkflowHost(): void {
  installDurableHost(workflowHost);
}
