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
            onObservedSeq?.(envelope.seq);
            yield envelope.payload as SessionInboxPayload | WorkflowToolRunMessageBatch;
          }
        },
      };
    },
    async confirm() {},
    async dispose(hook) {
      hook.controller.abort();
    },
    isTakenOver(error) {
      return error instanceof TakenOverError;
    },
    ownerRunId() {
      return `${activation.actorId}:gen:${activation.generation}`;
    },
  };
}
