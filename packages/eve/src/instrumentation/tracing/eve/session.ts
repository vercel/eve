import type { Context, SpanContext } from "@opentelemetry/api";
import { enteredView } from "#harness/session-machine/current.js";
import { turnUsage } from "#harness/session-usage.js";
import { contextStorage } from "#context/container.js";
import { callTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import {
  type InstrumentationSessionStartedEvent,
  type InstrumentationTraceContext,
  type InstrumentationTraceSeed,
  type InstrumentationTurnStartedEvent,
  type InstrumentationTurnSettledEvent,
  type InstrumentationSessionEndedEvent,
} from "#instrumentation/lifecycle.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { TraceCapturePolicy } from "#instrumentation/tracing/eve/otel-declaration.js";
import {
  isSampledTrace,
  resolveTracePolicy,
  resolveTracePolicyDecision,
} from "#shared/trace-policy.js";
import type {
  AgentSessionTraceState,
  AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { readInstrumentationDecision } from "#shared/trace-policy.js";
import { eveActivationMetadata } from "#instrumentation/tracing/eve/metadata.js";
import { eveTurnIdentity } from "#instrumentation/tracing/eve/operation-input.js";
import type { createEveCapturePolicy } from "#instrumentation/tracing/eve/policy.js";
import type { AgentTurnTraceState } from "#instrumentation/tracing/eve/agent-trace-state.js";
import { applyPrincipalTraceDecision } from "#instrumentation/principal-summary.js";
import { normalizeInstrumentationChannelKind } from "#shared/instrumentation-channel-kind.js";
import type { ConversationEnvironment } from "#context/conversation-context.js";
import { ROOT_CONTEXT } from "@opentelemetry/api";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import {
  traceSessionIdOf,
  withOperationTraceContext,
} from "#instrumentation/tracing/eve/conversation-context.js";
import type { AgentSpanIdGenerator, AgentRun, TraceLink, TurnOperation } from "@vercel/agent-runs";

interface EveSessionTracingInput {
  readonly tracing: AgentRun;
  readonly idGenerator: AgentSpanIdGenerator;
  readonly environment: ConversationEnvironment;
  readonly frameworkVersion: string;
  readonly stateStore: AgentTraceStateStore;
  readonly tracePolicy?: TraceCapturePolicy;
  readonly capturePolicy: ReturnType<typeof createEveCapturePolicy>;
}

type SessionMetadata = Omit<InstrumentationSessionStartedEvent, "idempotencyKey" | "type">;

interface EveSessionTracing {
  readonly ensureSessionContext: (event: SessionMetadata) => Promise<AgentSessionTraceState>;
  readonly prepareSessionTrace: (
    event: InstrumentationSessionStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace: (
    event: InstrumentationTurnStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readTurnTraceContext(sessionId: string, turnId: string): Promise<SpanContext | undefined>;
  turnFor(sessionId: string, turnId: string, context?: Context): Promise<TurnOperation | undefined>;
  dropped(sessionId: string, turnId: string): Promise<boolean>;
  turnSettled(event: InstrumentationTurnSettledEvent): Promise<void>;
  sessionEnded(event: InstrumentationSessionEndedEvent): Promise<void>;
}

export function createEveSessionTracing(input: EveSessionTracingInput): EveSessionTracing {
  const ensureSessionContext = async (event: SessionMetadata): Promise<AgentSessionTraceState> => {
    let state = await input.stateStore.get("session", event.sessionId);
    if (state === undefined) {
      const channelAudience = normalizeChannelAudience(event.channelAudience);
      const decision = resolveSessionTraceDecision(
        event,
        channelAudience,
        input.environment,
        input.tracePolicy,
      );
      state = {
        agentName: event.agentName,
        channelAudience,
        channelKind: event.channelKind,
        channelType: event.channelType,
        decision,
        context: initialSessionContext(input, event, decision),
        parentLineage: event.parentLineage,
        rootSessionId: event.rootSessionId,
        traceSessionId: traceSessionIdOf(event),
        scheduleId: event.scheduleId,
        title: event.title,
      };
      await input.stateStore.set("session", event.sessionId, state);
    }
    return state;
  };

  const prepareSessionTrace = async (
    event: InstrumentationSessionStartedEvent,
  ): Promise<InstrumentationTraceSeed> => {
    const session = await ensureSessionContext(event);
    return portableSpanContext(session.context, session.decision);
  };

  const turnKey = (sessionId: string, turnId: string) => JSON.stringify([sessionId, turnId]);

  async function readTurnTraceContext(sessionId: string, turnId: string) {
    return (await input.stateStore.get("turn", turnKey(sessionId, turnId)))?.context;
  }

  async function turnFor(sessionId: string, turnId: string, context?: Context) {
    const turn = await input.stateStore.get("turn", turnKey(sessionId, turnId));
    if (turn === undefined || !isSampledTrace(turn.context)) return undefined;
    const session = await input.stateStore.get("session", sessionId);
    return input.tracing.resume({
      identity: eveTurnIdentity({ sessionId, rootSessionId: turn.rootSessionId, turnId }),
      context: withOperationTraceContext(
        context ?? withChannelAudience(ROOT_CONTEXT, session?.channelAudience),
        { sessionId, ...turn },
      ),
    });
  }

  async function dropped(sessionId: string, turnId: string): Promise<boolean> {
    const trace = await readTurnTraceContext(sessionId, turnId);
    return trace !== undefined && !isSampledTrace(trace);
  }

  const prepareTurnTrace = async (
    event: InstrumentationTurnStartedEvent,
  ): Promise<InstrumentationTraceSeed> => {
    const prepared = await input.stateStore.get("turn", turnKey(event.sessionId, event.turnId));
    if (prepared !== undefined) {
      const session = await input.stateStore.get("session", event.sessionId);
      return portableSpanContext(prepared.context, session?.decision);
    }

    const session = await ensureSessionContext(event);
    const useInitialContext = event.sequence === 0;
    const caller = useInitialContext ? event.parentTraceContext : undefined;
    const emit = session.decision?.action === "record";
    const nested = caller !== undefined && !("isRemote" in caller && caller.isRemote === true);
    const reserved = useInitialContext
      ? {
          ...session.context,
          traceId: nested ? caller.traceId : session.context.traceId,
          isRemote: false,
        }
      : {
          traceId: input.idGenerator.deriveTraceId(`turn:${event.idempotencyKey}`),
          spanId: input.idGenerator.deriveSpanId(`turn:${event.idempotencyKey}`),
          traceFlags: emit ? 1 : 0,
          isRemote: false,
        };
    const agentName =
      session.agentName ?? (event.parentLineage ?? session.parentLineage)?.subagentName;
    let turn: AgentTurnTraceState = {
      agentName,
      caller: caller === undefined ? undefined : adoptedSpanContext(caller),
      context: reserved,
      currentPrincipal: applyPrincipalTraceDecision(event.currentPrincipal, session.decision),
      initiatorPrincipal: applyPrincipalTraceDecision(event.initiatorPrincipal, session.decision),
      parentLineage: event.parentLineage ?? session.parentLineage,
      rootSessionId: event.rootSessionId,
      traceSessionId: traceSessionIdOf(event),
      sequence: event.sequence,
      startTimeMs: Date.now(),
      subagentName: (event.parentLineage ?? session.parentLineage)?.subagentName,
    };
    if (isSampledTrace(reserved)) {
      const operation = await input.tracing.turn({
        ...eveActivationMetadata({ session, turn, sessionId: event.sessionId }),
        agentName,
        identity: eveTurnIdentity({ ...event, sessionId: event.sessionId }),
        framework: { name: "eve", version: input.frameworkVersion },
        capture: { emit: true, ...(await input.capturePolicy.forOperation(event)) },
        reference: reserved,
        parent: nested ? adoptedSpanContext(caller) : undefined,
        links: activationLinks(turn),
        startTimeMs: turn.startTimeMs,
        context: hostContext(session.channelAudience, event),
      });
      turn = { ...turn, context: { ...reserved, traceFlags: operation.reference.traceFlags } };
    }
    await input.stateStore.set("turn", turnKey(event.sessionId, event.turnId), turn);
    return portableSpanContext(turn.context, session.decision);
  };

  async function endTurn(
    sessionId: string,
    turnId: string,
    ending?: Pick<
      InstrumentationTurnSettledEvent,
      "outcome" | "error" | "errorCode" | "steps" | "toolCalls"
    >,
    fallbackCounts?: { readonly steps?: number; readonly toolCalls?: number },
  ) {
    const turn = await input.stateStore.get("turn", turnKey(sessionId, turnId));
    if (turn === undefined) return;
    const session = await input.stateStore.get("session", sessionId);
    const operation = await turnFor(sessionId, turnId);
    if (operation !== undefined) {
      const metadata = eveActivationMetadata({ session, turn, sessionId });
      const steps = ending?.steps ?? turn.steps ?? fallbackCounts?.steps;
      const toolCalls = ending?.toolCalls ?? turn.toolCalls ?? fallbackCounts?.toolCalls;
      const view = currentEnteredView();
      const usage = view === undefined ? undefined : turnUsage(view, turnId);
      const hasUsage =
        usage !== undefined &&
        (usage.inputTokens > 0 ||
          usage.outputTokens > 0 ||
          usage.cacheReadTokens > 0 ||
          usage.cacheWriteTokens > 0 ||
          usage.costUsd !== undefined ||
          usage.marketCostUsd !== undefined);
      const turnTracingUsage = hasUsage
        ? {
            ...(usage.costUsd !== undefined && { costUsd: usage.costUsd }),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            inputTokenDetails: {
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
            },
          }
        : undefined;
      operation.attributes({
        ...metadata.attributes,
        ...(steps !== undefined && { "eve.turn.steps": steps }),
        ...(toolCalls !== undefined && { "eve.turn.tool_calls": toolCalls }),
        ...(usage?.costUsd !== undefined && { "gen_ai.usage.cost": usage.costUsd }),
        ...(usage?.marketCostUsd !== undefined && {
          "gen_ai.usage.market_cost": usage.marketCostUsd,
        }),
      });
      operation.links(activationLinks(turn) ?? []);
      if (ending === undefined) {
        await operation.complete({
          outcomeUnknown: true,
          ...(turnTracingUsage !== undefined && { usage: turnTracingUsage }),
        });
      } else if (ending.outcome === "failed") {
        const error = ending.error;
        await operation.complete({
          outcome: "failed",
          failed: true,
          error,
          errorType: ending.errorCode ?? (error instanceof Error ? error.name : undefined),
          ...(turnTracingUsage !== undefined && { usage: turnTracingUsage }),
        });
      } else {
        await operation.complete({
          outcome: ending.outcome,
          ...(turnTracingUsage !== undefined && { usage: turnTracingUsage }),
        });
      }
    }
    await input.stateStore.delete("turn", turnKey(sessionId, turnId));
  }

  return {
    ensureSessionContext,
    prepareSessionTrace,
    prepareTurnTrace,
    readTurnTraceContext,
    turnFor,
    dropped,
    async turnSettled(event) {
      const view = currentEnteredView();
      if (
        view?.session.status === "ended" &&
        view.session.outcome === "failed" &&
        view.session.closedAt === view.turns[event.turnId]?.closedAt
      ) {
        if (event.steps !== undefined || event.toolCalls !== undefined) {
          const existing = await input.stateStore.get(
            "turn",
            turnKey(event.sessionId, event.turnId),
          );
          if (existing !== undefined) {
            await input.stateStore.set("turn", turnKey(event.sessionId, event.turnId), {
              ...existing,
              ...(event.steps !== undefined && { steps: event.steps }),
              ...(event.toolCalls !== undefined && { toolCalls: event.toolCalls }),
            });
          }
        }
        return;
      }
      await endTurn(event.sessionId, event.turnId, event);
    },
    async sessionEnded(event) {
      if (event.turnId === undefined) return;
      const counts = turnCountersFromView(currentEnteredView(), event.turnId);
      await endTurn(
        event.sessionId,
        event.turnId,
        event.outcome === "failed"
          ? { outcome: event.outcome, error: event.error, errorCode: event.errorCode }
          : undefined,
        counts,
      );
    },
  };
}

function currentEnteredView(): SessionView | undefined {
  const ctx = contextStorage.getStore();
  return ctx === undefined ? undefined : enteredView(ctx);
}

function turnCountersFromView(
  view: SessionView | undefined,
  turnId: string,
): { readonly steps?: number; readonly toolCalls?: number } {
  if (view === undefined) return {};
  const steps = Object.values(view.runs).filter(
    (run) => "turnId" in run.owner && run.owner.turnId === turnId,
  ).length;
  const toolCalls = Object.values(view.calls).filter(
    (row) => callTurn(view, row) === turnId,
  ).length;
  return { steps, toolCalls };
}

function hostContext(
  audience: ChannelAudience | undefined,
  operation: {
    readonly sessionId: string;
    readonly rootSessionId?: string;
    readonly traceSessionId?: string;
  },
) {
  return withOperationTraceContext(withChannelAudience(ROOT_CONTEXT, audience), operation);
}

function activationLinks(turn: AgentTurnTraceState): TraceLink[] | undefined {
  const links: TraceLink[] = [];
  if (turn.caller?.isRemote === true)
    links.push({ context: turn.caller, relationship: "agent.dispatch" });
  if (turn.channelDelivery?.requestTraceContext !== undefined)
    links.push({
      context: turn.channelDelivery.requestTraceContext,
      relationship: "channel.request",
    });
  return links.length === 0 ? undefined : links;
}

function portableSpanContext(
  spanContext: SpanContext,
  decision?: InstrumentationTraceSeed["decision"],
): InstrumentationTraceSeed {
  return {
    decision,
    spanId: spanContext.spanId,
    traceFlags: spanContext.traceFlags,
    traceId: spanContext.traceId,
  };
}

function adoptedSpanContext(handed: InstrumentationTraceContext): SpanContext {
  return {
    isRemote: "isRemote" in handed && handed.isRemote === true,
    spanId: handed.spanId,
    traceFlags: handed.traceFlags,
    traceId: handed.traceId,
  };
}

function initialSessionContext(
  input: EveSessionTracingInput,
  event: SessionMetadata,
  decision: ReturnType<typeof resolveTracePolicy>,
): SpanContext {
  const handed = event.traceSeed;
  if (handed !== undefined) {
    return {
      ...adoptedSpanContext(handed),
      traceFlags: decision.action === "drop" ? 0 : handed.traceFlags,
    };
  }
  const key = `session:${event.sessionId}`;
  const parent = event.parentTraceContext;
  const local = parent !== undefined && !("isRemote" in parent && parent.isRemote === true);
  return {
    traceId: local ? parent.traceId : input.idGenerator.deriveTraceId(key),
    spanId: input.idGenerator.deriveSpanId(key),
    traceFlags: decision.action === "record" ? 1 : 0,
  };
}

function resolveSessionTraceDecision(
  event: SessionMetadata,
  audience: ChannelAudience,
  environment: ConversationEnvironment,
  policy: TraceCapturePolicy | undefined,
): ReturnType<typeof resolveTracePolicy> {
  const content = { audience, environment };
  if (event.parentTraceContext !== undefined && !isSampledTrace(event.parentTraceContext)) {
    return { action: "drop" };
  }
  if (event.traceSeed?.decision !== undefined) {
    return readInstrumentationDecision(event.traceSeed.decision) ?? { action: "drop" };
  }
  if (event.traceSeed !== undefined) {
    return resolveTracePolicyDecision(isSampledTrace(event.traceSeed), content);
  }
  if (event.parentTraceContext !== undefined) {
    return resolveTracePolicyDecision(isSampledTrace(event.parentTraceContext), content);
  }
  if (event.agentName === undefined) {
    return policy === undefined ? resolveTracePolicyDecision(true, content) : { action: "drop" };
  }
  return resolveTracePolicy(policy, {
    agentName: event.agentName,
    audience,
    channel: {
      kind: normalizeInstrumentationChannelKind(event.channelKind ?? event.channelType),
    },
    environment,
    principalType: "unknown",
  });
}
