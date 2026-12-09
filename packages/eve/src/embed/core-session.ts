import { randomUUID } from "node:crypto";

import type { SessionCapabilities } from "#shared/session-types.js";
import { createCoreAgent, type CoreAgentInput } from "#embed/core-agent.js";
import type { ContinuationDriver } from "#execution/continuation-driver.js";
import type { HostPorts } from "#execution/core-host.js";
import {
  createBuiltinDurableDriver,
  extractBuiltinDurableBodies,
} from "#execution/core-actors/durable-tools.js";
import {
  createFencedActorRuntime,
  type ActorDeliverResult,
  type FencedActorRuntime,
} from "#execution/core-actors/fenced-actor.js";
import { loadHistoryChunks } from "#execution/core-actors/session-record.js";
import {
  createMemoryStorage,
  createSqliteStorage,
  type SessionStorage,
} from "#execution/core-actors/storage.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SessionPublication } from "#harness/types.js";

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
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  history(): Promise<readonly HarnessModelMessage[]>;
  close(): void;
}

export function memory(): SessionStorage {
  return createMemoryStorage();
}

export function sqlite(filename: string): SessionStorage {
  return createSqliteStorage(filename);
}

export function createCoreSession(options: CoreSessionOptions): CoreSessionHandle {
  const storage = options.storage ?? createMemoryStorage();
  const sessionId = options.sessionId ?? `session_${randomUUID()}`;
  const core = createCoreAgent(options.agent);
  const continuations: ContinuationDriver[] = [...(options.continuations ?? [])];
  const durableBodies = extractBuiltinDurableBodies(options.agent.tools);
  if (Object.keys(durableBodies).length > 0) {
    continuations.push(createBuiltinDurableDriver(durableBodies, { now: options.now }));
  }

  const runtime = createFencedActorRuntime({
    agent: core.agent,
    capabilities: options.capabilities ?? { requestInput: true },
    continuations,
    hostPorts: options.hostPorts,
    leaseMs: options.leaseMs,
    now: options.now,
    onEvent:
      options.onEvent === undefined
        ? undefined
        : (_sid, publication, messages) => options.onEvent!(publication, messages),
    resolveModel: core.resolveModel,
    storage,
    tools: core.tools,
  });

  return {
    async answer(interactionId, answer, deliverOptions) {
      const deliveryId = `d_${randomUUID()}`;
      const responseId = `r_${randomUUID()}`;
      return await runtime.deliver(
        sessionId,
        {
          answers: [
            {
              deliveryId,
              interactionId,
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
    close() {
      storage.close?.();
    },
    cancel: () => runtime.cancel(sessionId),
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
    runtime,
    scanDueAlarms: (at) => runtime.scanDueAlarms(at),
    send: (message, deliverOptions) => runtime.deliver(sessionId, { message }, deliverOptions),
    sessionId,
    storage,
    wake: (wakeOptions) => runtime.wake(sessionId, wakeOptions),
  };
}
