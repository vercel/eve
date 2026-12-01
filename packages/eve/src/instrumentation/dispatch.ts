import {
  withInstrumentationDecision,
  withoutInstrumentationContent,
} from "#instrumentation/content.js";
import {
  attemptIdempotencyKey,
  type CreateInstrumentationHooksOptions,
  type InstrumentationDispatchGroups,
  type InstrumentationEvent,
  type InstrumentationEventHandler,
  type InstrumentationHooks,
  type InstrumentationHooksInput,
  type InstrumentationProviderDefinition,
  type InstrumentationTraceBindingOptions,
} from "#instrumentation/lifecycle.js";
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
import { createLogger, formatError } from "#internal/logging.js";
import { traceContentCeilingToDecision } from "#shared/forwarded-trace-policy.js";
import { intersectInstrumentationDecisions } from "#shared/instrumentation-decision.js";
import { resolveTracePolicy, type TraceCaptureContext } from "#shared/trace-policy.js";

const log = createLogger("harness.instrumentation-dispatch");
const DEFAULT_HANDLER_TIMEOUT_MS = 5_000;

function snapshotValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value !== "object" || value === null) return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(snapshotValue(entry, seen));
    return Object.freeze(copy);
  }
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value) as object | null;
  } catch {
    return value;
  }
  if (proto !== Object.prototype && proto !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) copy[key] = snapshotValue(entry, seen);
  return Object.freeze(copy);
}

function stateOwner(event: InstrumentationEvent): InstrumentationStateOwner {
  if (
    event.type === "delivery.consumed" ||
    event.type === "delivery.settled" ||
    event.type === "memory.operation.started" ||
    event.type === "memory.operation.settled"
  )
    return { sessionId: event.sessionId, turnId: event.turnId };
  if (!("scope" in event)) return {};
  if (event.type.startsWith("call.") || event.type.startsWith("interaction."))
    return { sessionId: event.scope.sessionId, turnId: event.scope.turnId };
  return event.type.startsWith("model.") ? { attemptId: attemptIdempotencyKey(event.scope) } : {};
}

async function dispatchToProvider(
  provider: InstrumentationProviderDefinition,
  event: InstrumentationEvent,
  timeoutMs: number,
  visibleEvent: () => InstrumentationEvent,
): Promise<void> {
  if ("scope" in event && isTurnScope(event.scope) && provider.receivesTurnScopes !== true) return;
  const owner = stateOwner(event);
  const namespace = provider.stateNamespace ?? provider.name;
  if (isInstrumentationStateAbandoned(namespace, event.idempotencyKey)) return;
  const handler = provider.events?.[event.type];
  if (handler === undefined) return;
  const state = instrumentationStateSlot(namespace, event.idempotencyKey, owner);
  const startedBoundary =
    event.type.endsWith(".started") ||
    event.type === "delivery.consumed" ||
    event.type === "call.requested" ||
    event.type === "interaction.opened";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      (async () => {
        const visible = visibleEvent();
        await (handler as InstrumentationEventHandler<InstrumentationEvent>)(
          provider.projectEvent ? await provider.projectEvent(visible) : visible,
          { state },
        );
        return true;
      })(),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          state.revoke();
          if (startedBoundary) abandonInstrumentationState(namespace, event.idempotencyKey, owner);
          resolve(false);
        }, timeoutMs);
      }),
    ]);
    if (!settled)
      log.warn("instrumentation provider timed out", {
        boundary: event.type,
        provider: provider.name,
        timeoutMs,
      });
  } catch (error) {
    log.warn("instrumentation provider failed", {
      boundary: event.type,
      error: formatError(error),
      provider: provider.name,
    });
  } finally {
    clearTimeout(timer);
    state.revoke();
  }
}

const isDispatchGroups = (
  value: InstrumentationHooksInput,
): value is InstrumentationDispatchGroups => !Array.isArray(value);

export function createInstrumentationDispatcher(
  input: InstrumentationHooksInput,
  options: CreateInstrumentationHooksOptions,
): InstrumentationHooks {
  const timeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const groups: Required<InstrumentationDispatchGroups> = isDispatchGroups(input)
    ? {
        parallel: input.parallel ?? [],
        serialAfter: input.serialAfter ?? [],
        serialBefore: input.serialBefore ?? [],
      }
    : {
        parallel: [],
        serialAfter: [],
        serialBefore: input.map((p, i) => ({ ...p, name: p.name ?? `provider-${String(i)}` })),
      };
  const providers = [...groups.serialBefore, ...groups.parallel, ...groups.serialAfter];
  const warned = new Set<InstrumentationProviderDefinition>();

  function forTrace(
    trace: TraceCaptureContext,
    bindingOptions?: InstrumentationTraceBindingOptions,
  ): InstrumentationHooks {
    const snapshots = new WeakMap<object, unknown>();
    const ceiling =
      bindingOptions?.ceiling === undefined
        ? undefined
        : traceContentCeilingToDecision(bindingOptions.ceiling);
    const decisions = new Map(
      providers.map((provider) => {
        const decision = resolveTracePolicy(provider.tracePolicy, trace, (error) => {
          if (warned.has(provider)) return;
          warned.add(provider);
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
    const capturesDirection = (
      list: Iterable<ReturnType<typeof decisions.get>>,
      direction: "recordInputs" | "recordOutputs",
    ): boolean => {
      for (const decision of list)
        if (decision?.action === "record" && decision[direction]) return true;
      return false;
    };
    const capturesInputs = capturesDirection(decisions.values(), "recordInputs");
    const capturesOutputs = capturesDirection(decisions.values(), "recordOutputs");
    const authored = groups.parallel.map((provider) => decisions.get(provider));
    const admitted = (provider: InstrumentationProviderDefinition): boolean =>
      decisions.get(provider)?.action === "record";

    const publish = async (event: InstrumentationEvent): Promise<void> => {
      let snapshot = snapshots.get(event) as InstrumentationEvent | undefined;
      if (snapshot === undefined) {
        snapshot = snapshotValue(
          withInstrumentationDecision(event, {
            action: "record",
            recordInputs: capturesInputs,
            recordOutputs: capturesOutputs,
          }),
          snapshots,
        ) as InstrumentationEvent;
        if ("scope" in event && "scope" in snapshot) copyScopeMarks(event.scope, snapshot.scope);
        snapshots.set(event, snapshot);
      }
      const projections = new Map<string, InstrumentationEvent>();
      const visible = (provider: InstrumentationProviderDefinition): InstrumentationEvent => {
        const decision = decisions.get(provider);
        if (decision === undefined || decision.action === "drop")
          return withoutInstrumentationContent(snapshot);
        if (decision.recordInputs && decision.recordOutputs) return snapshot;
        const key = `${String(decision.recordInputs)}:${String(decision.recordOutputs)}`;
        let projection = projections.get(key);
        if (projection === undefined) {
          projection = withInstrumentationDecision(snapshot, decision);
          projections.set(key, projection);
        }
        return projection;
      };

      try {
        try {
          for (const provider of groups.serialBefore)
            if (admitted(provider))
              await dispatchToProvider(provider, snapshot, timeoutMs, () => visible(provider));
          const parallel = groups.parallel.filter(admitted);
          const settled = await Promise.allSettled(
            parallel.map((provider) =>
              dispatchToProvider(provider, snapshot, timeoutMs, () => visible(provider)),
            ),
          );
          const rejected = settled.find(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (rejected !== undefined) throw rejected.reason;
        } finally {
          for (const provider of groups.serialAfter)
            if (admitted(provider))
              await dispatchToProvider(provider, snapshot, timeoutMs, () => visible(provider));
        }
      } finally {
        const type = snapshot.type;
        if (
          type.endsWith(".completed") ||
          type.endsWith(".failed") ||
          type.endsWith(".cancelled") ||
          type.endsWith(".settled") ||
          type === "session.ended" ||
          type === "model.retried"
        )
          releaseAllInstrumentationState(snapshot.idempotencyKey);
        if (type === "model.settled" || type === "model.retried")
          releaseAllInstrumentationAttemptState(attemptIdempotencyKey(snapshot.scope));
        if (type === "session.ended") releaseAllInstrumentationTurnState(snapshot.sessionId);
        if (type === "turn.settled" && snapshot.outcome !== "completed")
          releaseAllInstrumentationTurnState(snapshot.sessionId, snapshot.turnId);
      }
    };

    return {
      authoredCapturesInputs: capturesDirection(authored, "recordInputs"),
      authoredCapturesOutputs: capturesDirection(authored, "recordOutputs"),
      capturesContent: capturesInputs || capturesOutputs,
      capturesInputs,
      capturesOutputs,
      forTrace,
      publish,
    };
  }

  let loggedUnbound = false;
  return {
    capturesContent: false,
    forTrace,
    async publish(event) {
      if (!loggedUnbound) {
        loggedUnbound = true;
        log.debug("instrumentation event published without trace binding", {
          eventType: event.type,
        });
      }
    },
  };
}
