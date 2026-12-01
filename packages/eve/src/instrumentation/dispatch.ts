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
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(snapshotValue(entry, seen));
    return Object.freeze(copy);
  }
  if (typeof value !== "object" || value === null) return value;
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value) as object | null;
  } catch {
    return value;
  }
  if (proto !== Object.prototype && proto !== null) return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [k, v] of Object.entries(value)) copy[k] = snapshotValue(v, seen);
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
  const ns = provider.stateNamespace ?? provider.name;
  if (isInstrumentationStateAbandoned(ns, event.idempotencyKey)) return;
  const handler = provider.events?.[event.type];
  if (handler === undefined) return;
  const state = instrumentationStateSlot(ns, event.idempotencyKey, owner);
  const startedBoundary =
    event.type.endsWith(".started") ||
    event.type === "delivery.consumed" ||
    event.type === "call.requested" ||
    event.type === "interaction.opened";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      (async () => {
        const ev = visibleEvent();
        await (handler as InstrumentationEventHandler<InstrumentationEvent>)(
          provider.projectEvent ? await provider.projectEvent(ev) : ev,
          { state },
        );
        return true;
      })(),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          state.revoke();
          if (startedBoundary) abandonInstrumentationState(ns, event.idempotencyKey, owner);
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

export function createInstrumentationDispatcher(
  input: InstrumentationHooksInput,
  options: CreateInstrumentationHooksOptions,
): InstrumentationHooks {
  const timeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const groups: Required<InstrumentationDispatchGroups> = Array.isArray(input)
    ? {
        parallel: [],
        serialAfter: [],
        serialBefore: input.map((p, i) => ({ ...p, name: p.name ?? `provider-${String(i)}` })),
      }
    : {
        parallel: (input as InstrumentationDispatchGroups).parallel ?? [],
        serialAfter: (input as InstrumentationDispatchGroups).serialAfter ?? [],
        serialBefore: (input as InstrumentationDispatchGroups).serialBefore ?? [],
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
      providers.map((p) => {
        const dec = resolveTracePolicy(p.tracePolicy, trace, (error) => {
          if (warned.has(p)) return;
          warned.add(p);
          log.warn("instrumentation provider trace policy failed", {
            error: formatError(error),
            provider: p.name,
          });
        });
        return [
          p,
          ceiling === undefined ? dec : intersectInstrumentationDecisions(dec, ceiling),
        ] as const;
      }),
    );
    const hasDir = (
      list: Iterable<ReturnType<typeof decisions.get>>,
      dir: "recordInputs" | "recordOutputs",
    ) => {
      for (const d of list) if (d?.action === "record" && d[dir]) return true;
      return false;
    };
    const capturesInputs = hasDir(decisions.values(), "recordInputs");
    const capturesOutputs = hasDir(decisions.values(), "recordOutputs");
    const authored = groups.parallel.map((p) => decisions.get(p));
    const authoredCapturesInputs = hasDir(authored, "recordInputs");
    const authoredCapturesOutputs = hasDir(authored, "recordOutputs");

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
      const visible = (p: InstrumentationProviderDefinition): InstrumentationEvent => {
        const d = decisions.get(p);
        if (d === undefined || d.action === "drop") return withoutInstrumentationContent(snapshot);
        if (d.recordInputs && d.recordOutputs) return snapshot;
        const key = `${String(d.recordInputs)}:${String(d.recordOutputs)}`;
        let proj = projections.get(key);
        if (proj === undefined) {
          proj = withInstrumentationDecision(snapshot, d);
          projections.set(key, proj);
        }
        return proj;
      };
      const admitted = (p: InstrumentationProviderDefinition) =>
        decisions.get(p)?.action === "record";

      try {
        try {
          for (const p of groups.serialBefore)
            if (admitted(p)) await dispatchToProvider(p, snapshot, timeoutMs, () => visible(p));
          const parallel = groups.parallel.filter(admitted);
          if (parallel.length === 1) {
            await dispatchToProvider(parallel[0]!, snapshot, timeoutMs, () =>
              visible(parallel[0]!),
            );
          } else if (parallel.length > 1) {
            const results = await Promise.allSettled(
              parallel.map((p) => dispatchToProvider(p, snapshot, timeoutMs, () => visible(p))),
            );
            const rejected = results.find(
              (r): r is PromiseRejectedResult => r.status === "rejected",
            );
            if (rejected !== undefined) throw rejected.reason;
          }
        } finally {
          for (const p of groups.serialAfter)
            if (admitted(p)) await dispatchToProvider(p, snapshot, timeoutMs, () => visible(p));
        }
      } finally {
        const t = snapshot.type;
        if (
          t.endsWith(".completed") ||
          t.endsWith(".failed") ||
          t.endsWith(".cancelled") ||
          t.endsWith(".settled") ||
          t === "session.ended" ||
          t === "model.retried"
        )
          releaseAllInstrumentationState(snapshot.idempotencyKey);
        if (t === "model.settled" || t === "model.retried")
          releaseAllInstrumentationAttemptState(attemptIdempotencyKey(snapshot.scope));
        if (t === "session.ended") releaseAllInstrumentationTurnState(snapshot.sessionId);
        if (t === "turn.settled" && snapshot.outcome !== "completed")
          releaseAllInstrumentationTurnState(snapshot.sessionId, snapshot.turnId);
      }
    };

    return {
      authoredCapturesInputs,
      authoredCapturesOutputs,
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
