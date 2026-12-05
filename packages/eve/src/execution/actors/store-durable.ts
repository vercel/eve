import type { Actors } from "#execution/actors/types.js";
import type { DeliveryAddress, DurableHost } from "#execution/hosts.js";
import type { SessionLineStore } from "#execution/session-line-store.js";
import type { SubscriptionOwners } from "#runtime/subscriptions/owners.js";

export interface StoreDurableHostOptions {
  readonly name?: string;
  readonly actors: Actors;
  readonly callbackBaseUrl?: () => string | undefined;
  readonly createRuntime: DurableHost["createRuntime"];
  readonly subscriptions: SubscriptionOwners;
}

export function actorIdForDeliveryAddress(to: DeliveryAddress): string {
  if ("hook" in to) return `hook:${to.hook}`;
  if ("signIn" in to) return `signin:${to.signIn}`;
  return typeof to.session === "string"
    ? `session:${to.session}`
    : `session:${to.session.sessionId}`;
}

export function createStoreLineStore(actors: Actors): SessionLineStore {
  return {
    readable(sessionId, startIndex = 0) {
      const actorId = `session:${sessionId}`;
      const controller = new AbortController();
      const iterator = actors
        .tail(actorId, { afterIndex: startIndex, signal: controller.signal })
        [Symbol.asyncIterator]();
      return new ReadableStream<Uint8Array>({
        async pull(streamController) {
          const next = await iterator.next();
          if (next.done === true) {
            streamController.close();
            return;
          }
          streamController.enqueue(next.value);
        },
        async cancel() {
          controller.abort();
          await iterator.return?.();
        },
      });
    },
    async tail(sessionId) {
      const lines = await actors.readStream(`session:${sessionId}`, 0);
      return lines.length - 1;
    },
    async assertReadable(sessionId) {
      const state = await actors.readState(`session:${sessionId}`);
      if (state === undefined) {
        const lines = await actors.readStream(`session:${sessionId}`, 0);
        if (lines.length === 0) {
          throw new Error(`Session "${sessionId}" has no readable stream.`);
        }
      }
    },
  };
}

export function createStoreDurableHost(options: StoreDurableHostOptions): DurableHost {
  const lineStore = createStoreLineStore(options.actors);
  return {
    name: options.name ?? "store",
    async deliver(to, payload) {
      await options.actors.deliver(actorIdForDeliveryAddress(to), {
        kind: "deliver",
        payload,
      });
    },
    async runStatus(runId) {
      const state = await options.actors.readState(runId);
      if (state === undefined) return "not_found";
      return state.status === "completed" ? "completed" : "running";
    },
    async cancelRun(runId, reason) {
      await options.actors.deliver(runId, {
        kind: "cancel",
        payload: { kind: "cancel", reason },
      });
    },
    lineStore,
    stepAttempt() {
      return undefined;
    },
    callbackBaseUrl() {
      return options.callbackBaseUrl?.();
    },
    createRuntime: options.createRuntime,
    subscriptions: options.subscriptions,
  };
}
