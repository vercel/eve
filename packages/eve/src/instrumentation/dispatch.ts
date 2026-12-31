import { attemptIdempotencyKey } from "#instrumentation/idempotency.js";
import type { ContextAccessor } from "#context/key.js";
import { copyScopeMarks, isTurnScope } from "#instrumentation/scope.js";
import {
  abandonInstrumentationState,
  instrumentationStateSlot,
  isInstrumentationStateAbandoned,
  releaseAllInstrumentationAttemptState,
  releaseAllInstrumentationState,
  releaseAllInstrumentationTurnState,
  type InstrumentationStateOwner,
} from "#instrumentation/state.js";
import {
  withInstrumentationDecision,
  withoutInstrumentationContent,
} from "#instrumentation/content-policy.js";
import { createLogger, formatError } from "#context/logging.js";
import { traceContentCeilingToDecision } from "#shared/trace-policy.js";
import { intersectInstrumentationDecisions } from "#shared/trace-policy.js";
import { resolveTracePolicy } from "#shared/trace-policy.js";
import type { TraceCaptureContext } from "#shared/trace-policy.js";

import type {
  CreateInstrumentationHooksOptions,
  InstrumentationDispatchGroups,
  InstrumentationEvent,
  InstrumentationEventHandler,
  InstrumentationHooks,
  InstrumentationHooksInput,
  InstrumentationProviderDefinition,
  InstrumentationTraceBindingOptions,
} from "#instrumentation/lifecycle.js";

const log = createLogger("harness.instrumentation-dispatch");
const DEFAULT_HANDLER_TIMEOUT_MS = 5_000;

export function createInstrumentationDispatcher(
  input: InstrumentationHooksInput,
  options: CreateInstrumentationHooksOptions,
): InstrumentationHooks {
  const handlerTimeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const groups = normalizeDispatchGroups(input);
  const providers = [...groups.serialBefore, ...groups.parallel, ...groups.serialAfter];
  const hasHandlers = (...types: InstrumentationEvent["type"][]) =>
    providers.some(({ events }) => types.some((type) => events?.[type] !== undefined));
  const warnedPolicyFailures = new Set<InstrumentationProviderDefinition>();

  function forTrace(
    trace: TraceCaptureContext,
    options?: InstrumentationTraceBindingOptions,
  ): InstrumentationHooks {
    const stateCtx = options?.ctx;
    const snapshots = new WeakMap<object, unknown>();
    const ceiling =
      options?.ceiling === undefined ? undefined : traceContentCeilingToDecision(options.ceiling);
    const decisions = new Map(
      providers.map((provider) => {
        const decision = resolveTracePolicy(provider.tracePolicy, trace, (error) => {
          if (warnedPolicyFailures.has(provider)) return;
          warnedPolicyFailures.add(provider);
          log.warn("instrumentation provider trace policy failed", {
            error: formatError(error),
            provider: provider.name,
          });
        });
        return [
          provider,
          ceiling === undefined ? decision : intersectInstrumentationDecisions(decision, ceiling),
        ] as const;
      }),
    );
    const capturesInputs = [...decisions.values()].some(
      (decision) => decision.action === "record" && decision.recordInputs,
    );
    const capturesOutputs = [...decisions.values()].some(
      (decision) => decision.action === "record" && decision.recordOutputs,
    );
    const capturesContent = capturesInputs || capturesOutputs;

    const publish = async (event: InstrumentationEvent): Promise<void> => {
      const snapshot = snapshotInstrumentationEvent(
        withInstrumentationDecision(event, {
          action: "record",
          recordInputs: capturesInputs,
          recordOutputs: capturesOutputs,
        }),
        snapshots,
        event,
      );
      const projections = new Map<string, InstrumentationEvent>();
      const visibleEvent = (provider: InstrumentationProviderDefinition): InstrumentationEvent => {
        const decision = decisions.get(provider);
        if (decision === undefined || decision.action === "drop") {
          return withoutInstrumentationContent(snapshot);
        }
        if (
          decision.recordInputs &&
          snapshot.type === "decision.started" &&
          Array.isArray(snapshot.input?.state) &&
          snapshot.input.state.some((part) => part?.type === "file")
        ) {
          return snapshotPlainValue(snapshot, new WeakMap(), true) as InstrumentationEvent;
        }
        if (decision.recordInputs && decision.recordOutputs) return snapshot;
        const key = `${String(decision.recordInputs)}:${String(decision.recordOutputs)}`;
        let projected = projections.get(key);
        if (projected === undefined) {
          projected = withInstrumentationDecision(snapshot, decision);
          projections.set(key, projected);
        }
        return projected;
      };
      const admitted = (provider: InstrumentationProviderDefinition): boolean =>
        decisions.get(provider)?.action === "record";

      const dispatch = (provider: InstrumentationProviderDefinition) =>
        dispatchToProvider(
          provider,
          snapshot,
          handlerTimeoutMs,
          () => visibleEvent(provider),
          stateCtx,
        );

      try {
        try {
          for (const provider of groups.serialBefore) {
            if (!admitted(provider)) continue;
            await dispatch(provider);
          }

          const parallel = groups.parallel.filter(admitted);
          if (parallel.length === 1) {
            await dispatch(parallel[0]!);
          } else if (parallel.length > 1) {
            const results = await Promise.allSettled(parallel.map(dispatch));
            const rejected = results.find(
              (result): result is PromiseRejectedResult => result.status === "rejected",
            );
            if (rejected !== undefined) throw rejected.reason;
          }
        } finally {
          for (const provider of groups.serialAfter) {
            if (!admitted(provider)) continue;
            await dispatch(provider);
          }
        }
      } finally {
        releaseTerminalState(snapshot, stateCtx);
      }
    };

    return {
      hasHandlers,
      capturesContent,
      capturesInputs,
      capturesOutputs,
      forTrace,
      publish,
    };
  }

  let loggedUnboundPublish = false;
  return {
    hasHandlers,
    capturesContent: false,
    forTrace,
    async publish(event) {
      if (!loggedUnboundPublish) {
        loggedUnboundPublish = true;
        log.debug("instrumentation event published without trace binding", {
          eventType: event.type,
        });
      }
    },
  };
}

function snapshotInstrumentationEvent(
  event: InstrumentationEvent,
  snapshots: WeakMap<object, unknown>,
  source: InstrumentationEvent,
): InstrumentationEvent {
  const existing = snapshots.get(source);
  if (existing !== undefined) return existing as InstrumentationEvent;
  const snapshot = snapshotPlainValue(event, snapshots) as InstrumentationEvent;
  if ("scope" in source && "scope" in snapshot) {
    copyScopeMarks(source.scope, snapshot.scope);
  }
  snapshots.set(source, snapshot);
  return snapshot;
}

export function snapshotPlainValue(
  value: unknown,
  seen: WeakMap<object, unknown>,
  copyFileData = false,
): unknown {
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(snapshotPlainValue(entry, seen, copyFileData));
    return Object.freeze(copy);
  }

  if (typeof value !== "object" || value === null) return value;
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
  } catch {
    return value;
  }
  if (prototype !== Object.prototype && prototype !== null) {
    if (!copyFileData) return value;
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return value.slice(0);
    if (value instanceof URL) return new URL(value.href);
  }

  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = snapshotPlainValue(entry, seen, copyFileData);
  }
  return Object.freeze(copy);
}

function normalizeDispatchGroups(
  input: InstrumentationHooksInput,
): Required<InstrumentationDispatchGroups> {
  if (!Array.isArray(input)) {
    const groups = input as InstrumentationDispatchGroups;
    return {
      parallel: groups.parallel ?? [],
      serialAfter: groups.serialAfter ?? [],
      serialBefore: groups.serialBefore ?? [],
    };
  }

  return {
    parallel: [],
    serialAfter: [],
    serialBefore: input.map((provider, index) => ({
      ...provider,
      name: provider.name ?? `provider-${String(index)}`,
    })),
  };
}

async function dispatchToProvider(
  provider: InstrumentationProviderDefinition,
  event: InstrumentationEvent,
  handlerTimeoutMs: number,
  visibleEvent: () => InstrumentationEvent,
  stateCtx: ContextAccessor | undefined,
): Promise<void> {
  const startedBoundary =
    event.type.endsWith(".started") ||
    event.type === "delivery.consumed" ||
    event.type === "call.requested" ||
    event.type === "interaction.opened";
  if ("scope" in event && isTurnScope(event.scope) && provider.receivesTurnScopes !== true) return;
  const owner = stateOwner(event);
  const providerName = provider.name;
  const stateNamespace = provider.stateNamespace ?? providerName;
  if (isInstrumentationStateAbandoned(stateNamespace, event.idempotencyKey, stateCtx)) return;
  const handler = provider.events?.[event.type];
  if (handler === undefined) return;
  const state = instrumentationStateSlot(stateNamespace, event.idempotencyKey, owner, stateCtx);
  const isInternal =
    provider.stateNamespace?.startsWith("internal:") === true ||
    provider.receivesTurnScopes === true;
  const handlerContext =
    isInternal && stateCtx !== undefined ? { ctx: stateCtx, state } : { state };
  try {
    const settled = await withTimeout(
      async () => {
        const eventForProvider = visibleEvent();
        await (handler as InstrumentationEventHandler<InstrumentationEvent>)(
          provider.projectEvent === undefined
            ? eventForProvider
            : await provider.projectEvent(eventForProvider, stateCtx),
          handlerContext,
        );
      },
      handlerTimeoutMs,
      () => {
        state.revoke();
        if (startedBoundary) {
          abandonInstrumentationState(stateNamespace, event.idempotencyKey, owner, stateCtx);
        }
      },
    );
    if (!settled) {
      log.warn("instrumentation provider timed out", {
        boundary: event.type,
        provider: providerName,
        timeoutMs: handlerTimeoutMs,
      });
    }
  } catch (error) {
    log.warn("instrumentation provider failed", {
      boundary: event.type,
      error: formatError(error),
      provider: providerName,
    });
  } finally {
    state.revoke();
  }
}

async function withTimeout(
  run: () => void | PromiseLike<void>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(run()).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          onTimeout();
          resolve(false);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function stateOwner(event: InstrumentationEvent): InstrumentationStateOwner {
  if (
    event.type === "delivery.consumed" ||
    (event.type === "delivery.settled" && event.outcome === "ignored") ||
    (event.type === "delivery.settled" && event.outcome === "handled") ||
    (event.type === "delivery.settled" && event.outcome === "failed") ||
    event.type === "decision.started" ||
    event.type === "decision.settled" ||
    event.type === "memory.operation.started" ||
    event.type === "memory.operation.settled"
  ) {
    return { sessionId: event.sessionId, turnId: event.turnId };
  }
  if (!("scope" in event)) return {};
  if (event.type.startsWith("call.") || event.type.startsWith("interaction.")) {
    return { sessionId: event.scope.sessionId, turnId: event.scope.turnId };
  }
  return event.type.startsWith("model.call.") || event.type.startsWith("model.")
    ? { attemptId: attemptIdempotencyKey(event.scope) }
    : {};
}

function releaseTerminalState(
  event: InstrumentationEvent,
  stateCtx: ContextAccessor | undefined,
): void {
  if (isTerminal(event.type)) releaseAllInstrumentationState(event.idempotencyKey, stateCtx);
  if (event.type === "model.settled" || event.type === "model.retried") {
    releaseAllInstrumentationAttemptState(attemptIdempotencyKey(event.scope), stateCtx);
  }
  if (event.type === "session.ended")
    releaseAllInstrumentationTurnState(event.sessionId, undefined, stateCtx);
  if (event.type === "turn.settled" && event.outcome !== "completed") {
    releaseAllInstrumentationTurnState(event.sessionId, event.turnId, stateCtx);
  }
}

function isTerminal(type: InstrumentationEvent["type"]): boolean {
  return (
    type.endsWith(".completed") ||
    type.endsWith(".failed") ||
    type.endsWith(".cancelled") ||
    type.endsWith(".settled") ||
    type === "session.ended" ||
    type === "model.retried"
  );
}
