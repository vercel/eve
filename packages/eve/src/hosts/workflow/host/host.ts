import { getStepMetadata, getWorkflowMetadata } from "#compiled/@workflow/core/index.js";
import { RunExpiredError } from "#compiled/@workflow/errors/index.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { resolveSessionStreamVersion } from "#execution/eve-workflow-attributes.js";
import { installDurableHost, type DurableHost } from "#execution/hosts.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { syntheticSessionEndedLine } from "#harness/session-machine/deliveries.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import type { SessionLineStore, SessionStreamTailInfo } from "#shared/session-line-store.js";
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

function recordEndsSession(value: unknown): boolean {
  if (isStoredLine(value)) {
    return (
      "facts" in value &&
      value.facts.some(
        (fact) =>
          fact !== null &&
          typeof fact === "object" &&
          (fact as { readonly type?: unknown }).type === "session.ended",
      )
    );
  }
  if (value === null || typeof value !== "object") return false;
  const type = (value as { readonly type?: unknown }).type;
  return type === "session.ended" || type === "session.completed" || type === "session.failed";
}

async function tailRecordEndsSession(sessionId: string, physicalTail: number): Promise<boolean> {
  const reader = parseNdjsonStream<unknown>(() =>
    getRun(sessionId).getReadable({ startIndex: physicalTail }),
  ).getReader();
  try {
    const { done, value } = await reader.read();
    return !done && recordEndsSession(value);
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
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

async function failedTailOf(
  sessionId: string,
  run: Awaited<ReturnType<typeof readReadableRun>>,
  knownPhysicalTail?: number,
): Promise<SessionStreamTailInfo | undefined> {
  if (run.status !== "failed") return undefined;
  let physicalTail = knownPhysicalTail;
  if (physicalTail === undefined) {
    const tailStream = getRun(sessionId).getReadable();
    try {
      physicalTail = await tailStream.getTailIndex();
    } catch {
      physicalTail = -1;
    } finally {
      await tailStream.cancel().catch(() => {});
    }
  }
  const streamVersion = resolveSessionStreamVersion(run.attributes);
  if (physicalTail >= 0 && (await tailRecordEndsSession(sessionId, physicalTail))) {
    return { streamVersion, tailIndex: physicalTail };
  }
  const at = (run.completedAt ?? run.updatedAt)?.toISOString();
  return {
    streamVersion,
    syntheticSessionEnded: syntheticSessionEndedLine(at === undefined ? {} : { at }),
    tailIndex: physicalTail + 1,
  };
}

const workflowLineStore: SessionLineStore = {
  readable: (sessionId, startIndex) => getRun(sessionId).getReadable({ startIndex }),
  async tail(sessionId) {
    return (await workflowLineStore.tailInfo!(sessionId)).tailIndex;
  },
  async tailInfo(sessionId) {
    const readable = getRun(sessionId).getReadable();
    try {
      const [run, physicalTail] = await Promise.all([
        readReadableRun(sessionId),
        readable.getTailIndex(),
      ]);
      return (
        (await failedTailOf(sessionId, run, physicalTail)) ?? {
          streamVersion: resolveSessionStreamVersion(run.attributes),
          tailIndex: physicalTail,
        }
      );
    } finally {
      await readable.cancel().catch(() => {});
    }
  },
  async failedTail(sessionId) {
    try {
      return await failedTailOf(sessionId, await readReadableRun(sessionId));
    } catch (error) {
      if (isRunNotFound(error)) return undefined;
      throw error;
    }
  },
  async assertReadable(sessionId) {
    return await failedTailOf(sessionId, await readReadableRun(sessionId));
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
