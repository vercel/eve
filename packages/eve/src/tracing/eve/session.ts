import {
  ROOT_CONTEXT,
  type Context,
  type SpanContext,
} from "#compiled/@opentelemetry/api/index.js";
import {
  createAgentRun,
  type AgentRun,
  type AgentSpanIdGenerator,
  type AgentTelemetry,
  type TraceLink,
  type TurnInput,
  type TurnOperation,
} from "#compiled/@vercel/agent-runs/index.js";
import { contextStorage } from "#context/container.js";
import { enteredView } from "#harness/session-machine/current.js";
import type {
  InstrumentationSessionEndedEvent,
  InstrumentationSessionStartedEvent,
  InstrumentationTraceContext,
  InstrumentationTraceSeed,
  InstrumentationTurnSettledEvent,
  InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import { applyPrincipalTraceDecision } from "#instrumentation/session-context.js";
import { normalizeInstrumentationChannelKind } from "#internal/instrumentation.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationEnvironment } from "#shared/conversation-context.js";
import { resolveConversationId } from "#shared/conversation-identity.js";
import { readInstrumentationDecision } from "#shared/instrumentation-decision.js";
import {
  isSampledTrace,
  resolveTracePolicy,
  resolveTracePolicyDecision,
} from "#shared/trace-policy.js";
import type {
  AgentSessionTraceState,
  AgentTraceStateStore,
  AgentTurnTraceState,
} from "#tracing/eve/agent-trace-state.js";
import { withChannelAudience } from "#tracing/eve/channel-audience-context.js";
import { traceSessionIdOf, withOperationTraceContext } from "#tracing/eve/conversation-context.js";
import type { TraceCapturePolicy } from "#tracing/eve/otel-declaration.js";
import type { createEveCapturePolicy } from "#tracing/eve/policy.js";

export const eveTurnIdentity = (input: {
  readonly sessionId: string;
  readonly rootSessionId?: string;
  readonly turnId: string;
}) => ({
  conversationId: resolveConversationId(input.rootSessionId ?? input.sessionId),
  runId: input.sessionId,
  turnId: input.turnId,
});

export const createEveTracing = (input: {
  readonly telemetry: AgentTelemetry;
  readonly stateStore: AgentTraceStateStore;
}): AgentRun =>
  createAgentRun({
    telemetry: input.telemetry,
    checkpointer: {
      get: (key) => input.stateStore.get("checkpoint", key),
      set: (key, value) => input.stateStore.set("checkpoint", key, value),
      delete: (key) => input.stateStore.delete("checkpoint", key),
    },
  });

function parseJson(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function eveActivationMetadata(input: {
  readonly session?: AgentSessionTraceState;
  readonly turn: AgentTurnTraceState;
  readonly sessionId: string;
}): Pick<TurnInput, "sequence" | "lineage" | "channel" | "attributes"> {
  const { session, turn, sessionId } = input;
  const lineage = turn.parentLineage ?? session?.parentLineage;
  const owns = lineage === undefined || turn.traceSessionId === sessionId;
  const delivery = turn.channelDelivery;
  const kind =
    delivery?.channelKind ??
    (!owns
      ? undefined
      : (session?.channelKind ??
        (session?.channelType === undefined
          ? undefined
          : normalizeInstrumentationChannelKind(session.channelType))));
  return {
    sequence: turn.sequence,
    lineage: lineage && {
      agentName: turn.subagentName,
      parentCallId: lineage.callId,
      parentRunId: lineage.sessionId,
    },
    channel: {
      kind,
      origin:
        !owns || kind === undefined
          ? undefined
          : session?.scheduleId === undefined
            ? "channel"
            : "schedule",
    },
    attributes: {
      "agent.channel.audience": session?.channelAudience,
      "agent.session.title":
        owns && session?.decision?.action === "record" && session.decision.recordInputs
          ? session.title
          : undefined,
      "agent.schedule.id": lineage === undefined ? session?.scheduleId : undefined,
      "agent.principal.current.type": turn.currentPrincipal?.type,
      "agent.principal.current.id":
        turn.currentPrincipal && "id" in turn.currentPrincipal
          ? turn.currentPrincipal.id
          : undefined,
      "agent.principal.initiator.type": turn.initiatorPrincipal?.type,
      "agent.principal.initiator.id":
        turn.initiatorPrincipal && "id" in turn.initiatorPrincipal
          ? turn.initiatorPrincipal.id
          : undefined,
      "agent.channel.name": delivery?.channelName,
      "agent.channel.delivery.id": delivery?.deliveryId,
      "agent.channel.request.id": delivery?.requestId,
      "agent.channel.delivery.input":
        delivery?.inputAttribute === undefined
          ? undefined
          : JSON.stringify(parseJson(delivery.inputAttribute)),
    },
  };
}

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

const portable = (
  sc: SpanContext,
  decision?: InstrumentationTraceSeed["decision"],
): InstrumentationTraceSeed => ({
  decision,
  spanId: sc.spanId,
  traceFlags: sc.traceFlags,
  traceId: sc.traceId,
});

const adopted = (handed: InstrumentationTraceContext): SpanContext => ({
  isRemote: "isRemote" in handed && handed.isRemote === true,
  spanId: handed.spanId,
  traceFlags: handed.traceFlags,
  traceId: handed.traceId,
});

const activationLinks = (turn: AgentTurnTraceState): TraceLink[] | undefined => {
  const links: TraceLink[] = [];
  if (turn.caller?.isRemote === true)
    links.push({ context: turn.caller, relationship: "agent.dispatch" });
  if (turn.channelDelivery?.requestTraceContext !== undefined)
    links.push({
      context: turn.channelDelivery.requestTraceContext,
      relationship: "channel.request",
    });
  return links.length === 0 ? undefined : links;
};

function resolveSessionDecision(
  event: SessionMetadata,
  audience: ChannelAudience,
  environment: ConversationEnvironment,
  policy: TraceCapturePolicy | undefined,
) {
  const content = { audience, environment };
  if (event.parentTraceContext !== undefined && !isSampledTrace(event.parentTraceContext))
    return { action: "drop" } as const;
  if (event.traceSeed?.decision !== undefined)
    return readInstrumentationDecision(event.traceSeed.decision) ?? ({ action: "drop" } as const);
  if (event.traceSeed !== undefined)
    return resolveTracePolicyDecision(isSampledTrace(event.traceSeed), content);
  if (event.parentTraceContext !== undefined)
    return resolveTracePolicyDecision(isSampledTrace(event.parentTraceContext), content);
  if (event.agentName === undefined)
    return policy === undefined
      ? resolveTracePolicyDecision(true, content)
      : ({ action: "drop" } as const);
  return resolveTracePolicy(policy, {
    agentName: event.agentName,
    audience,
    channel: { kind: normalizeInstrumentationChannelKind(event.channelKind ?? event.channelType) },
    environment,
    principalType: "unknown",
  });
}

export function createEveSessionTracing(input: EveSessionTracingInput) {
  const turnKey = (sessionId: string, turnId: string) => JSON.stringify([sessionId, turnId]);

  async function ensureSessionContext(event: SessionMetadata): Promise<AgentSessionTraceState> {
    let state = await input.stateStore.get("session", event.sessionId);
    if (state !== undefined) return state;
    const channelAudience = normalizeChannelAudience(event.channelAudience);
    const decision = resolveSessionDecision(
      event,
      channelAudience,
      input.environment,
      input.tracePolicy,
    );
    const handed = event.traceSeed;
    const parent = event.parentTraceContext;
    const local = parent !== undefined && !("isRemote" in parent && parent.isRemote === true);
    const key = `session:${event.sessionId}`;
    state = {
      agentName: event.agentName,
      channelAudience,
      channelKind: event.channelKind,
      channelType: event.channelType,
      decision,
      context:
        handed !== undefined
          ? { ...adopted(handed), traceFlags: decision.action === "drop" ? 0 : handed.traceFlags }
          : {
              traceId: local ? parent.traceId : input.idGenerator.deriveTraceId(key),
              spanId: input.idGenerator.deriveSpanId(key),
              traceFlags: decision.action === "record" ? 1 : 0,
            },
      parentLineage: event.parentLineage,
      rootSessionId: event.rootSessionId,
      traceSessionId: traceSessionIdOf(event),
      scheduleId: event.scheduleId,
      title: event.title,
    };
    await input.stateStore.set("session", event.sessionId, state);
    return state;
  }

  async function readTurnTraceContext(sessionId: string, turnId: string) {
    return (await input.stateStore.get("turn", turnKey(sessionId, turnId)))?.context;
  }

  async function turnFor(
    sessionId: string,
    turnId: string,
    ctx?: Context,
  ): Promise<TurnOperation | undefined> {
    const turn = await input.stateStore.get("turn", turnKey(sessionId, turnId));
    if (turn === undefined || !isSampledTrace(turn.context)) return undefined;
    const session = await input.stateStore.get("session", sessionId);
    return input.tracing.resume({
      identity: eveTurnIdentity({ sessionId, rootSessionId: turn.rootSessionId, turnId }),
      context: withOperationTraceContext(
        ctx ?? withChannelAudience(ROOT_CONTEXT, session?.channelAudience),
        { sessionId, ...turn },
      ),
    });
  }

  async function endTurn(
    sessionId: string,
    turnId: string,
    ending?: { readonly outcome: "cancelled" | "completed" | "failed"; readonly error?: unknown },
  ) {
    const turn = await input.stateStore.get("turn", turnKey(sessionId, turnId));
    if (turn === undefined) return;
    const session = await input.stateStore.get("session", sessionId);
    const op = await turnFor(sessionId, turnId);
    if (op !== undefined) {
      op.attributes(eveActivationMetadata({ session, turn, sessionId }).attributes ?? {});
      op.links(activationLinks(turn) ?? []);
      if (ending === undefined) await op.complete({ outcomeUnknown: true });
      else if (ending.outcome === "failed")
        await op.complete({
          outcome: "failed",
          failed: true,
          error: ending.error,
          errorType: ending.error instanceof Error ? ending.error.name : undefined,
        });
      else await op.complete({ outcome: ending.outcome });
    }
    await input.stateStore.delete("turn", turnKey(sessionId, turnId));
  }

  return {
    readTurnTraceContext,
    turnFor,
    async dropped(sessionId: string, turnId: string): Promise<boolean> {
      const t = await readTurnTraceContext(sessionId, turnId);
      return t !== undefined && !isSampledTrace(t);
    },
    async prepareSessionTrace(event: InstrumentationSessionStartedEvent) {
      const s = await ensureSessionContext(event);
      return portable(s.context, s.decision);
    },
    async prepareTurnTrace(event: InstrumentationTurnStartedEvent) {
      const prepared = await input.stateStore.get("turn", turnKey(event.sessionId, event.turnId));
      if (prepared !== undefined) {
        const s = await input.stateStore.get("session", event.sessionId);
        return portable(prepared.context, s?.decision);
      }
      const session = await ensureSessionContext(event);
      const first = event.sequence === 0;
      const caller = first ? event.parentTraceContext : undefined;
      const emit = session.decision?.action === "record";
      const nested = caller !== undefined && !("isRemote" in caller && caller.isRemote === true);
      const reserved: SpanContext = first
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
      const lineage = event.parentLineage ?? session.parentLineage;
      const agentName = session.agentName ?? lineage?.subagentName;
      let turn: AgentTurnTraceState = {
        agentName,
        caller: caller && adopted(caller),
        context: reserved,
        currentPrincipal: applyPrincipalTraceDecision(event.currentPrincipal, session.decision),
        initiatorPrincipal: applyPrincipalTraceDecision(event.initiatorPrincipal, session.decision),
        parentLineage: lineage,
        rootSessionId: event.rootSessionId,
        traceSessionId: traceSessionIdOf(event),
        sequence: event.sequence,
        startTimeMs: Date.now(),
        subagentName: lineage?.subagentName,
      };
      if (isSampledTrace(reserved)) {
        const op = await input.tracing.turn({
          ...eveActivationMetadata({ session, turn, sessionId: event.sessionId }),
          agentName,
          identity: eveTurnIdentity({ ...event, sessionId: event.sessionId }),
          framework: { name: "eve", version: input.frameworkVersion },
          capture: { emit: true, ...(await input.capturePolicy.forOperation(event)) },
          reference: reserved,
          parent: nested ? adopted(caller) : undefined,
          links: activationLinks(turn),
          startTimeMs: turn.startTimeMs,
          context: withOperationTraceContext(
            withChannelAudience(ROOT_CONTEXT, session.channelAudience),
            event,
          ),
        });
        turn = { ...turn, context: { ...reserved, traceFlags: op.reference.traceFlags } };
      }
      await input.stateStore.set("turn", turnKey(event.sessionId, event.turnId), turn);
      return portable(turn.context, session.decision);
    },
    async turnSettled(event: InstrumentationTurnSettledEvent) {
      const ctx = contextStorage.getStore();
      const view = ctx === undefined ? undefined : enteredView(ctx);
      if (
        view?.session.status === "ended" &&
        view.session.outcome === "failed" &&
        view.session.closedAt === view.turns[event.turnId]?.closedAt
      )
        return;
      await endTurn(event.sessionId, event.turnId, { outcome: event.outcome, error: event.error });
    },
    async sessionEnded(event: InstrumentationSessionEndedEvent) {
      if (event.turnId === undefined) return;
      await endTurn(
        event.sessionId,
        event.turnId,
        event.outcome === "failed" ? { outcome: "failed", error: event.error } : undefined,
      );
    },
  };
}
