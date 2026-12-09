import type { SessionCapabilities } from "#shared/session-types.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import type { ContinuationDriver } from "#execution/continuation-driver.js";
import type { HostPorts } from "#execution/core-host.js";
import { createCoreActorRuntime } from "#execution/core-actors/core-subagents.js";
import type {
  ActorDeliverResult,
  FencedActorRuntime,
} from "#execution/core-actors/fenced-actor.js";
import {
  createStoredLineStore,
  streamStoredEvents,
  type StoredEventStreamOptions,
} from "#execution/core-actors/session-lines.js";
import { loadHistoryChunks } from "#execution/core-actors/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#execution/core-actors/storage.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import type { SessionPublication } from "#harness/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { encodeLineBytes } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";

export type CoreSessionStreamOptions = StoredEventStreamOptions;

export interface CoreSessionReader {
  readonly id: string;
  agent(target: { readonly data: { readonly sessionId: string } } | string): CoreSessionReader;
  stream(options?: CoreSessionStreamOptions): AsyncIterable<SessionStreamEvent>;
}

export interface CoreSessionOptions {
  readonly agent: CoreAgentInput;
  readonly storage?: SessionStorage;
  readonly sessionId?: string;
  readonly capabilities?: SessionCapabilities;
  readonly continuations?: readonly ContinuationDriver[];
  readonly hostPorts?: HostPorts;
  readonly leaseMs?: number;
  readonly now?: () => number;
  readonly onEvent?: (
    publication: SessionPublication,
    messages?: readonly import("ai").ModelMessage[],
  ) => Promise<void> | void;
}

export interface CoreSessionHandle {
  readonly sessionId: string;
  readonly runtime: FencedActorRuntime;
  readonly storage: SessionStorage;
  send(
    message: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult>;
  answer(
    interactionId: string,
    answer: { readonly optionId?: string; readonly text?: string },
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult>;
  wake(options?: { readonly abortSignal?: AbortSignal }): Promise<ActorDeliverResult | undefined>;
  cancel(): Promise<ActorDeliverResult | undefined>;
  clear(): Promise<ActorDeliverResult>;
  compact(options?: { readonly abortSignal?: AbortSignal }): Promise<ActorDeliverResult>;
  end(reason?: string): Promise<ActorDeliverResult>;
  pending(): Promise<readonly InteractionRow[]>;
  stream(options?: CoreSessionStreamOptions): AsyncIterable<SessionStreamEvent>;
  agent(target: { readonly data: { readonly sessionId: string } } | string): CoreSessionReader;
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  history(): Promise<readonly HarnessModelMessage[]>;
  close(): void;
}

export function memory(): SessionStorage {
  return createMemoryStorage();
}

export function createCoreSession(options: CoreSessionOptions): CoreSessionHandle {
  const ownsStorage = options.storage === undefined;
  const storage = options.storage ?? createMemoryStorage();
  const sessionId = options.sessionId ?? `session_${crypto.randomUUID()}`;
  const now = options.now ?? (() => Date.now());
  const lines = createStoredLineStore(storage);

  const runtime = createCoreActorRuntime(options.agent, {
    capabilities: options.capabilities ?? { requestInput: true },
    continuations: options.continuations,
    hostPorts: options.hostPorts,
    leaseMs: options.leaseMs,
    now,
    onEvent: async (sid, publication, messages) => {
      const events = eventsOf(publication);
      try {
        if (events.length > 0) {
          const at = new Date(now()).toISOString();
          for (const line of linesOf(events, at)) {
            await lines.append(sid, encodeLineBytes(line));
          }
          if (events.some((event) => event.type === "session.ended")) {
            await lines.close(sid);
          }
        }
      } finally {
        if (sid === sessionId) await options.onEvent?.(publication, messages);
      }
    },
    storage,
  });

  const readerOf = (
    target: { readonly data: { readonly sessionId: string } } | string,
  ): CoreSessionReader => {
    const childId = typeof target === "string" ? target : target.data.sessionId;
    return {
      agent: readerOf,
      id: childId,
      stream: (streamOptions) => streamStoredEvents(lines, childId, streamOptions),
    };
  };

  const stillRunning = async (): Promise<ActorDeliverResult> => {
    const record = await runtime.getRecord(sessionId);
    const pending = await runtime.pending(sessionId);
    return {
      fence: record?.fence ?? 0,
      openInteractionIds: pending.map((entry) => entry.row.interactionId),
      queuedOnly: false,
      sessionId,
      status: "running",
      ...(record?.wakeAt !== undefined && { wakeAt: record.wakeAt }),
    };
  };

  return {
    agent: readerOf,
    async answer(interactionId, answer, deliverOptions) {
      const deliveryId = `d_${crypto.randomUUID()}`;
      const responseId = `r_${crypto.randomUUID()}`;
      const owner = (await runtime.pending(sessionId)).find(
        (entry) => entry.row.interactionId === interactionId,
      );
      const targetInteractionId = owner?.targetInteractionId ?? interactionId;
      return await (owner?.runtime ?? runtime).deliver(
        owner?.sessionId ?? sessionId,
        {
          answers: [
            {
              deliveryId,
              interactionId: targetInteractionId,
              ...(answer.optionId !== undefined && { optionId: answer.optionId }),
              responseId,
              ...(answer.text !== undefined && { text: answer.text }),
            },
          ],
          deliveries: [{ deliveryId, parts: [] }],
        },
        deliverOptions,
      );
    },
    async cancel() {
      const result = await runtime.cancel(sessionId);
      if (await runtime.stopTasks(sessionId)) return result;
      return { ...(result ?? (await stillRunning())), status: "running" };
    },
    clear: () => runtime.clear(sessionId),
    close() {
      storage.close?.();
    },
    compact: (compactOptions) => runtime.compact(sessionId, compactOptions),
    async end(reason) {
      if (!(await runtime.stopTasks(sessionId))) return await stillRunning();
      const result = await runtime.end(sessionId, reason);
      await runtime.stopTasks(sessionId);
      if (result.exit?.kind === "ended") {
        await lines.close(sessionId).catch(() => undefined);
        if (ownsStorage) storage.close?.();
      }
      return result;
    },
    async history() {
      for (let attempt = 0; ; attempt += 1) {
        const record = await runtime.getRecord(sessionId);
        if (record === undefined) return [];
        try {
          return await loadHistoryChunks(storage, record.historyChunkIds);
        } catch (error) {
          if (attempt >= 2) throw error;
        }
      }
    },
    pending: async () => (await runtime.pending(sessionId)).map((entry) => entry.row),
    runtime,
    scanDueAlarms: (at) => runtime.scanDueAlarms(at),
    send: (message, deliverOptions) => runtime.deliver(sessionId, { message }, deliverOptions),
    sessionId,
    storage,
    stream: (streamOptions) => streamStoredEvents(lines, sessionId, streamOptions),
    wake: (wakeOptions) => runtime.wake(sessionId, wakeOptions),
  };
}
