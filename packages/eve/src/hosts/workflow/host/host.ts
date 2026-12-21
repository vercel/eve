import { getStepMetadata, getWorkflowMetadata } from "#compiled/@workflow/core/index.js";
import { RunExpiredError, StreamError } from "#compiled/@workflow/errors/index.js";
import { uploadStreamNamespace } from "#attachments/upload-refs.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { resolveSessionStreamVersion } from "#execution/eve-workflow-attributes.js";
import { installDurableHost, type DurableHost, type SessionUploadStore } from "#execution/hosts.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import { walkCauseChain } from "#shared/errors.js";
import { isRunExpired, isRunMissing } from "#shared/run-errors.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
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

export async function readReadableWorkflowRun(sessionId: string) {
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
      const [streamVersion, tailIndex] = await Promise.all([
        workflowLineStore.streamVersion!(sessionId),
        readable.getTailIndex(),
      ]);
      return { streamVersion, tailIndex };
    } finally {
      await readable.cancel().catch(() => {});
    }
  },
  async assertReadable(sessionId) {
    await readReadableWorkflowRun(sessionId);
  },
  async streamVersion(sessionId) {
    return resolveSessionStreamVersion((await readReadableWorkflowRun(sessionId)).attributes);
  },
};

const workflowUploadStore: SessionUploadStore = {
  async read(sessionId, uploadId, maxBytes) {
    const namespace = uploadStreamNamespace(uploadId);
    const stream = getRun(sessionId).getReadable<Uint8Array>({ namespace });
    try {
      const tailIndex = await stream.getTailIndex();
      if (tailIndex < 0) return { kind: "missing" };
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { kind: "too-large", byteLength: total };
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock();
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { kind: "ok", bytes: out };
    } catch (error) {
      if (isUploadMissingError(error)) return { kind: "missing" };
      throw error;
    } finally {
      await stream.cancel().catch(() => {});
    }
  },
};

function isUploadMissingError(error: unknown): boolean {
  if (isRunMissing(error) || isRunExpired(error)) return true;
  for (const candidate of walkCauseChain(error)) {
    if (StreamError.is(candidate) && (candidate.status === 404 || candidate.status === 410)) {
      return true;
    }
  }
  return false;
}

export const workflowHost: DurableHost = {
  name: "workflow",
  uploadStore: workflowUploadStore,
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
