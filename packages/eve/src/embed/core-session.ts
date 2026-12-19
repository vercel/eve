import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { HostPorts } from "#context/core-host.js";
import { createLogger } from "#context/logging.js";
import { createCoreActorRuntime, type ChildUsageAttribution } from "#embed/core-subagents.js";
import type {
  ActorDeliverOptions,
  ActorDeliverResult,
  ActorInterruptOptions,
  FencedActorConfig,
  FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import {
  createActorLineStore,
  streamStoredEvents,
  type StoredEventStreamOptions,
} from "#hosts/fenced/session-lines.js";
import { loadHistoryChunks } from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type {
  AuthorizationCallbackInput,
  HarnessStepInput,
  SessionPublication,
} from "#harness/types.js";
import type { TurnPrincipalPolicy } from "#kernel/principal.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { attachClientContext } from "#shared/client-context.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { addTokenUsage, isUsageReading } from "#shared/token-usage-math.js";

const log = /*#__PURE__*/ createLogger("embed.core-session");

const ZERO_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

function normalizeUsageDelta(usage: Partial<TokenUsage>): TokenUsage | undefined {
  const inputTokens = isUsageReading(usage.inputTokens) ? usage.inputTokens : 0;
  const outputTokens = isUsageReading(usage.outputTokens) ? usage.outputTokens : 0;
  const cacheReadTokens = isUsageReading(usage.cacheReadTokens) ? usage.cacheReadTokens : 0;
  const cacheWriteTokens = isUsageReading(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0;
  const costUsd = isUsageReading(usage.costUsd) ? usage.costUsd : undefined;
  return inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + (costUsd ?? 0) > 0
    ? {
        cacheReadTokens,
        cacheWriteTokens,
        ...(costUsd !== undefined && { costUsd }),
        inputTokens,
        outputTokens,
      }
    : undefined;
}

export type CoreSessionStreamOptions = StoredEventStreamOptions;

export type CoreSessionExternalUsageProvider = (
  sessionId: string,
) => Promise<TokenUsage | undefined> | TokenUsage | undefined;

export interface CoreSessionDeliverOptions {
  readonly abortSignal?: AbortSignal;
  readonly auth?: SessionAuthContext | null;
  readonly clientContext?: readonly string[];
  readonly initiator?: SessionAuthContext | null;
  readonly principalPolicy?: TurnPrincipalPolicy;
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly turnPolicy?: "steer" | "queue";
}

export interface CoreSessionDeliverInput extends HarnessStepInput {
  readonly abortSignal?: AbortSignal;
  readonly clientContext?: readonly string[];
  readonly detached?: boolean;
}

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
  readonly externalUsage?: CoreSessionExternalUsageProvider;
  readonly hostPorts?: HostPorts;
  readonly leaseMs?: number;
  readonly now?: () => number;
  readonly onChildUsage?: (attribution: ChildUsageAttribution) => void;
  readonly onEvent?: (
    publication: SessionPublication,
    messages?: readonly import("ai").ModelMessage[],
    context?: Parameters<NonNullable<FencedActorConfig["onEvent"]>>[3],
  ) => Promise<void> | void;
}

export interface CoreSessionHandle {
  readonly sessionId: string;
  readonly runtime: FencedActorRuntime;
  readonly storage: SessionStorage;
  readonly closeSignal: AbortSignal;
  deliver(
    input: CoreSessionDeliverInput,
    options?: ActorDeliverOptions,
  ): Promise<ActorDeliverResult>;
  send(message: string, options?: CoreSessionDeliverOptions): Promise<ActorDeliverResult>;
  answer(
    interactionId: string,
    answer: { readonly optionId?: string; readonly text?: string },
    options?: CoreSessionDeliverOptions,
  ): Promise<ActorDeliverResult>;
  completeAuthorization(
    callbacks: readonly AuthorizationCallbackInput[],
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult>;
  wake(options?: { readonly abortSignal?: AbortSignal }): Promise<ActorDeliverResult | undefined>;
  cancel(): Promise<ActorDeliverResult | undefined>;
  interrupt(options?: ActorInterruptOptions): Promise<ActorDeliverResult | undefined>;
  clear(): Promise<ActorDeliverResult>;
  compact(options?: { readonly abortSignal?: AbortSignal }): Promise<ActorDeliverResult>;
  end(reason?: string): Promise<ActorDeliverResult>;
  pending(): Promise<readonly InteractionRow[]>;
  stream(options?: CoreSessionStreamOptions): AsyncIterable<SessionStreamEvent>;
  agent(target: { readonly data: { readonly sessionId: string } } | string): CoreSessionReader;
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  history(): Promise<readonly HarnessModelMessage[]>;
  usage(): Promise<TokenUsage>;
  recordExternalUsage(usage: Partial<TokenUsage>): void;
  onClose(dispose: () => void | Promise<void>): () => void;
  close(): Promise<void>;
}

export function memory(): SessionStorage {
  return createMemoryStorage();
}

export function createCoreSession(options: CoreSessionOptions): CoreSessionHandle {
  const ownsStorage = options.storage === undefined;
  const storage = options.storage ?? createMemoryStorage();
  const sessionId = options.sessionId ?? `session_${crypto.randomUUID()}`;
  const now = options.now ?? (() => Date.now());
  const lines = createActorLineStore(storage);
  const closeController = new AbortController();
  const disposers = new Set<{ readonly dispose: () => void | Promise<void> }>();
  let closing: Promise<void> | undefined;
  let recordedExternalUsage: TokenUsage | undefined;

  const readCallerExternalUsage: FencedActorConfig["externalUsage"] = async (sid) => {
    const a = await options.externalUsage?.(sid);
    const b = sid === sessionId ? recordedExternalUsage : undefined;
    return a === undefined ? b : b === undefined ? a : addTokenUsage(a, b);
  };

  const runDisposer = async (dispose: () => void | Promise<void>): Promise<void> => {
    try {
      await dispose();
    } catch (error) {
      log.warn("a session close disposer failed", { error, sessionId });
    }
  };

  const runtime = createCoreActorRuntime(options.agent, {
    capabilities: options.capabilities ?? { requestInput: true },
    continuations: options.continuations,
    externalUsage: readCallerExternalUsage,
    hostPorts: options.hostPorts,
    leaseMs: options.leaseMs,
    lines,
    now,
    onChildUsage: options.onChildUsage,
    onEvent:
      options.onEvent === undefined
        ? undefined
        : (sid, publication, messages, context) => {
            if (sid === sessionId) return options.onEvent?.(publication, messages, context);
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

  const withDeliverFields = (
    base: HarnessStepInput,
    options: CoreSessionDeliverOptions | undefined,
  ): HarnessStepInput => {
    if (options === undefined) return base;
    const { abortSignal: _abortSignal, clientContext, ...fields } = options;
    return attachClientContext({ ...base, ...fields }, clientContext);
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
        withDeliverFields(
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
        ),
        deliverOptions,
      );
    },
    completeAuthorization: (authorizationCallbacks, deliverOptions) =>
      runtime.deliver(sessionId, { authorizationCallbacks }, deliverOptions),
    async cancel() {
      const result = await runtime.cancel(sessionId);
      if (await runtime.stopTasks(sessionId)) return result;
      return { ...(result ?? (await stillRunning())), status: "running" };
    },
    clear: () => runtime.clear(sessionId),
    close() {
      if (closing !== undefined) return closing;
      const done = Promise.withResolvers<void>();
      closing = done.promise;
      closeController.abort();
      const registered = [...disposers].reverse();
      disposers.clear();
      void (async () => {
        try {
          for (const entry of registered) await runDisposer(entry.dispose);
          await storage.close?.();
          done.resolve();
        } catch (error) {
          done.reject(error);
        }
      })();
      return closing;
    },
    closeSignal: closeController.signal,
    compact: (compactOptions) => runtime.compact(sessionId, compactOptions),
    deliver(input, deliverOptions) {
      const {
        abortSignal: inputAbortSignal,
        clientContext,
        detached: inputDetached,
        ...stepFields
      } = input;
      const optSignal = deliverOptions?.abortSignal;
      const abortSignal =
        inputAbortSignal === undefined
          ? optSignal
          : optSignal === undefined
            ? inputAbortSignal
            : AbortSignal.any([inputAbortSignal, optSignal]);
      return runtime.deliver(sessionId, attachClientContext(stepFields, clientContext), {
        ...deliverOptions,
        ...(abortSignal !== undefined && { abortSignal }),
        detached: deliverOptions?.detached ?? inputDetached ?? true,
      });
    },
    async end(reason) {
      if (!(await runtime.stopTasks(sessionId))) return await stillRunning();
      const result = await runtime.end(sessionId, reason);
      await runtime.stopTasks(sessionId);
      if (result.exit?.kind === "ended" && ownsStorage) storage.close?.();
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
    async interrupt(interruptOptions) {
      let matched = false;
      const onMatch = () => {
        matched = true;
        interruptOptions?.onMatch?.();
      };
      const result =
        runtime.interrupt !== undefined
          ? await runtime.interrupt(sessionId, { ...interruptOptions, onMatch })
          : await runtime.cancel(sessionId, { ...interruptOptions, onMatch });
      if (!matched && result === undefined && interruptOptions?.turnId !== undefined) {
        return result;
      }
      if (await runtime.stopTasks(sessionId)) return result;
      return { ...(result ?? (await stillRunning())), status: "running" };
    },
    onClose(dispose) {
      if (closing !== undefined) {
        void runDisposer(dispose);
        return () => {};
      }
      const entry = { dispose };
      disposers.add(entry);
      return () => {
        disposers.delete(entry);
      };
    },
    pending: async () => (await runtime.pending(sessionId)).map((entry) => entry.row),
    recordExternalUsage(usage) {
      const delta = normalizeUsageDelta(usage);
      if (delta !== undefined) {
        recordedExternalUsage =
          recordedExternalUsage === undefined ? delta : addTokenUsage(recordedExternalUsage, delta);
      }
    },
    runtime,
    scanDueAlarms: (at) => runtime.scanDueAlarms(at),
    send: (message, deliverOptions) =>
      runtime.deliver(sessionId, withDeliverFields({ message }, deliverOptions), deliverOptions),
    sessionId,
    storage,
    stream: (streamOptions) => streamStoredEvents(lines, sessionId, streamOptions),
    async usage() {
      const [record, extra] = await Promise.all([
        runtime.getRecord(sessionId),
        runtime.externalUsage?.(sessionId),
      ]);
      const base = record?.state ? storedProjection(record.state).view.usage.total : ZERO_USAGE;
      return extra === undefined ? { ...base } : addTokenUsage(base, extra);
    },
    wake: (wakeOptions) => runtime.wake(sessionId, wakeOptions),
  };
}
