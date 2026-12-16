import { getStepMetadata, getWorkflowMetadata } from "#compiled/@workflow/core/index.js";
import { RunExpiredError } from "#compiled/@workflow/errors/index.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { resolveSessionStreamVersion } from "#execution/eve-workflow-attributes.js";
import { installDurableHost, type DurableHost } from "#execution/hosts.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import { parseNdjsonStream } from "#execution/ndjson-stream.js";
import { syntheticSessionEndedLine } from "#harness/session-machine/deliveries.js";
import { encodeLineBytes, isStoredLine } from "#protocol/session-events/envelope.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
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

const NEWLINE_BYTE = 0x0a;
const TERMINAL_POLL_MS = 1_000;

interface TerminalSessionStream {
  readonly physicalTail: number;
  readonly syntheticBytes?: Uint8Array;
}

function countNewlines(bytes: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === NEWLINE_BYTE) count += 1;
  }
  return count;
}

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

async function resolveTerminalSessionStream(
  sessionId: string,
  known?: {
    readonly physicalTail?: number;
    readonly run?: Awaited<ReturnType<typeof readReadableRun>>;
  },
): Promise<TerminalSessionStream | undefined> {
  let run = known?.run;
  if (run === undefined) {
    try {
      run = await readReadableRun(sessionId);
    } catch (error) {
      if (isRunNotFound(error)) return undefined;
      throw error;
    }
  }
  if (run.status !== "failed") return undefined;
  let physicalTail = known?.physicalTail;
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
  if (physicalTail >= 0 && (await tailRecordEndsSession(sessionId, physicalTail))) {
    return { physicalTail };
  }
  const at = (run.completedAt ?? run.updatedAt)?.toISOString();
  return {
    physicalTail,
    syntheticBytes: encodeLineBytes(syntheticSessionEndedLine(at === undefined ? {} : { at })),
  };
}

const workflowLineStore: SessionLineStore = {
  readable(sessionId, startIndex) {
    const requestedStart = startIndex ?? 0;
    const source = getRun(sessionId).getReadable({ startIndex });
    let sourceReader: ReadableStreamDefaultReader<Uint8Array> | undefined = source.getReader();
    let nextIndex = requestedStart >= 0 ? requestedStart : 0;
    let pendingRead: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined;
    let terminalCheck: Promise<TerminalSessionStream | undefined> | undefined;
    let terminal: TerminalSessionStream | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeCancel: (() => void) | undefined;
    let emittedSynthetic = false;
    let cancelled = false;

    const clearPoll = () => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      wakeCancel = undefined;
    };

    const releaseSource = async () => {
      clearPoll();
      const reader = sourceReader;
      sourceReader = undefined;
      pendingRead = undefined;
      if (reader === undefined) return;
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    };

    const finishAtEnd = async (
      controller: ReadableStreamDefaultController<Uint8Array>,
      resolved?: TerminalSessionStream,
    ) => {
      await releaseSource();
      if (cancelled) return;
      const finalTerminal = resolved ?? terminal ?? (await resolveTerminalSessionStream(sessionId));
      if (cancelled) return;
      if (
        !emittedSynthetic &&
        finalTerminal?.syntheticBytes !== undefined &&
        nextIndex <= finalTerminal.physicalTail + 1
      ) {
        emittedSynthetic = true;
        controller.enqueue(finalTerminal.syntheticBytes);
        return;
      }
      controller.close();
    };

    const deliver = async (
      controller: ReadableStreamDefaultController<Uint8Array>,
      result: { readonly done: boolean; readonly value?: Uint8Array },
      resolved?: TerminalSessionStream,
    ) => {
      pendingRead = undefined;
      if (!result.done && result.value !== undefined) {
        nextIndex += countNewlines(result.value);
        controller.enqueue(result.value);
        if (terminal !== undefined && nextIndex > terminal.physicalTail) await releaseSource();
        return;
      }
      await finishAtEnd(controller, resolved);
    };

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (emittedSynthetic) {
          controller.close();
          return;
        }
        if (
          sourceReader === undefined ||
          (terminal !== undefined && nextIndex > terminal.physicalTail)
        ) {
          await finishAtEnd(controller, terminal);
          return;
        }

        const read = (pendingRead ??= sourceReader.read());
        const fast = await Promise.race([
          read.then((result) => ({ kind: "read" as const, result })),
          new Promise<{ readonly kind: "idle" }>((resolve) =>
            queueMicrotask(() => resolve({ kind: "idle" })),
          ),
        ]);
        if (cancelled) return;
        if (fast.kind === "read") {
          await deliver(controller, fast.result);
          return;
        }

        while (!cancelled) {
          const check = (terminalCheck ??= resolveTerminalSessionStream(sessionId)
            .then((resolved) => {
              terminal = resolved;
              return resolved;
            })
            .catch(() => undefined));
          const raced = await Promise.race([
            read.then((result) => ({ kind: "read" as const, result })),
            check.then((resolved) => ({ kind: "terminal" as const, resolved })),
          ]);
          if (cancelled) return;
          if (raced.kind === "read") {
            await deliver(controller, raced.result, raced.result.done ? await check : undefined);
            return;
          }
          if (raced.resolved !== undefined) {
            if (nextIndex > raced.resolved.physicalTail) {
              await finishAtEnd(controller, raced.resolved);
              return;
            }
            const result = await read;
            if (cancelled) return;
            await deliver(controller, result, raced.resolved);
            return;
          }
          terminalCheck = undefined;
          const poll = await Promise.race([
            read.then((result) => ({ kind: "read" as const, result })),
            new Promise<{ readonly kind: "poll" }>((resolve) => {
              wakeCancel = () => resolve({ kind: "poll" });
              pollTimer = setTimeout(() => resolve({ kind: "poll" }), TERMINAL_POLL_MS);
            }),
          ]);
          clearPoll();
          if (cancelled) return;
          if (poll.kind === "read") {
            await deliver(controller, poll.result);
            return;
          }
        }
      },
      async cancel() {
        cancelled = true;
        wakeCancel?.();
        await releaseSource();
      },
    });
  },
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
      const terminal = await resolveTerminalSessionStream(sessionId, { physicalTail, run });
      return {
        streamVersion: resolveSessionStreamVersion(run.attributes),
        tailIndex: terminal?.syntheticBytes !== undefined ? physicalTail + 1 : physicalTail,
      };
    } finally {
      await readable.cancel().catch(() => {});
    }
  },
  async assertReadable(sessionId) {
    await readReadableRun(sessionId);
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
