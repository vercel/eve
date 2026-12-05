import { TakenOverError, type ActorActivation } from "#execution/actors/types.js";
import type {
  InboxHook,
  SessionInboxPayload,
  SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";
import type { WorkflowToolRunMessageBatch } from "#execution/tools/workflow/messages.js";

interface ActorInboxHook extends InboxHook {
  readonly controller: AbortController;
}

export function createActorsInboxTransport<TState>(
  activation: ActorActivation<TState>,
  onObservedSeq?: (seq: number) => void,
): SessionInboxTransport<ActorInboxHook> {
  const payloadSeq = new WeakMap<object, number>();
  const pendingSeqs = new Set<number>();
  let highestObserved = activation.consumedThrough;
  let lastConsumed = activation.consumedThrough;

  const advanceConsumed = (): void => {
    const next = pendingSeqs.size === 0 ? highestObserved : Math.min(...pendingSeqs) - 1;
    if (next > lastConsumed) {
      lastConsumed = next;
      onObservedSeq?.(lastConsumed);
    }
  };

  return {
    open(token) {
      const controller = new AbortController();
      return {
        token,
        controller,
        async *[Symbol.asyncIterator]() {
          for await (const envelope of activation.watchInbox(
            activation.consumedThrough,
            controller.signal,
          )) {
            if (envelope.seq > highestObserved) highestObserved = envelope.seq;
            const payload = envelope.payload as SessionInboxPayload | WorkflowToolRunMessageBatch;
            const target =
              typeof payload === "object" &&
              payload !== null &&
              "kind" in payload &&
              payload.kind === "workflow-batch"
                ? payload.messages.at(-1)
                : payload;
            if (typeof target === "object" && target !== null) {
              payloadSeq.set(target, envelope.seq);
              pendingSeqs.add(envelope.seq);
            } else {
              advanceConsumed();
            }
            yield payload;
          }
        },
      };
    },
    onConsume(payload) {
      const seq = payloadSeq.get(payload);
      if (seq === undefined) return;
      pendingSeqs.delete(seq);
      advanceConsumed();
    },
    async confirm() {},
    async dispose(hook) {
      hook.controller.abort();
    },
    isTakenOver(error) {
      return error instanceof TakenOverError;
    },
    ownerRunId() {
      return activation.actorId;
    },
  };
}
