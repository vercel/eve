import type { DeliverHookPayload } from "#channel/types.js";
import { contextStorage, type AlsContext } from "#context/container.js";
import { ChannelDeliveryKey, SessionTraceSeedKey } from "#context/keys.js";
import { eventsOf } from "#harness/publication.js";
import { RuntimeActionSettlementTimesKey } from "#harness/runtime-action-settlement-state.js";
import { cascade } from "#harness/session-machine/cascade.js";
import { currentView, enteredView } from "#harness/session-machine/current.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import type { HandleEventFn } from "#harness/types.js";
import {
  actionIdempotencyKey,
  attemptIdempotencyKey,
  channelDeliveryIdempotencyKey,
  inputIdempotencyKey,
  sessionIdempotencyKey,
  turnIdempotencyKey,
  type InstrumentationEvent,
  type InstrumentationHooks,
  type InstrumentationParentLineage,
  type InstrumentationScope,
  type InstrumentationTraceContext,
} from "#instrumentation/lifecycle.js";
import { instrumentationPrincipal } from "#instrumentation/session-context.js";
import { instrumentationScope, turnScope } from "#instrumentation/scope.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { isTerminalType } from "#protocol/session-events/catalog.js";
import type { Cause } from "#protocol/session-events/envelope.js";
import { copyView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { askedCall, decidingAnswer, responderOf } from "#protocol/session-projection/reader.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import type { InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import type { ConversationEnvironment } from "#shared/conversation-context.js";
import { shouldCaptureInstrumentationContent } from "#shared/instrumentation-content.js";
import { authorizationReasonCode } from "#tracing/eve/connection-authorization.js";

export interface CreateInstrumentationHandleEventInput {
  readonly deliveryInput?: DeliverHookPayload;
  readonly isFrameworkTool?: (name: string) => boolean;
  readonly functionId?: string;
  readonly traceSessionId?: string;
  readonly agentName?: string;
  readonly channelKind?: string;
  readonly channelAudience?: ChannelAudience;
  readonly environment?: ConversationEnvironment;
  readonly handleEvent?: HandleEventFn;
  readonly hooks?: InstrumentationHooks;
  readonly parentLineage?: InstrumentationParentLineage;
  readonly parentTraceContext?: InstrumentationTraceContext;
  readonly rootSessionId?: string;
  readonly scheduleId?: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly relayed?: boolean;
}

export interface AttemptPlace {
  readonly runId: string;
  readonly turnId?: string;
  readonly stepIndex?: number;
  readonly attempt: number;
}

export const attemptScopeOf = (
  session: Pick<
    CreateInstrumentationHandleEventInput,
    "channelAudience" | "functionId" | "rootSessionId" | "sessionId" | "traceSessionId"
  >,
  { runId, attempt, stepIndex, turnId }: AttemptPlace,
): InstrumentationScope =>
  instrumentationScope(
    {
      runId,
      attempt,
      channelAudience: session.channelAudience,
      functionId: session.functionId,
      rootSessionId: session.rootSessionId,
      sessionId: session.sessionId,
      traceSessionId: session.traceSessionId,
      turnId,
    },
    stepIndex,
  );

interface Line {
  readonly attemptScope: (place: AttemptPlace) => InstrumentationScope;
  readonly turnScope: (turnId: string) => InstrumentationScope;
  readonly capturesInputs: boolean;
  readonly capturesOutputs: boolean;
  readonly capturesPrincipalIds: boolean;
  readonly settledAtMs?: Readonly<Record<string, number>>;
  readonly startedAtMs: number;
  readonly view?: SessionView;
}

function deliveryEvent(
  event: SessionEvent,
  ctx: AlsContext | undefined,
  session: CreateInstrumentationHandleEventInput,
): InstrumentationEvent | undefined {
  if (event.type !== "delivery.consumed" && event.type !== "delivery.settled") return;
  const { deliveryId, turnId } = event.data;
  const idempotencyKey = channelDeliveryIdempotencyKey(session.sessionId, deliveryId);
  if (event.type === "delivery.settled")
    return { ...event.data, idempotencyKey, sessionId: session.sessionId, type: event.type };
  const raw = session.deliveryInput;
  const meta = raw?.deliveryMetadata?.find((item) => item.deliveryId === deliveryId);
  const fallback = ctx?.get(ChannelDeliveryKey);
  const channel = meta ?? (fallback?.deliveryId === deliveryId ? fallback : undefined);
  const payload = meta === undefined ? undefined : raw?.payloads[meta.payloadIndex];
  return {
    agentName: session.agentName,
    deliveryId,
    delivery: channel && {
      channelAudience: session.channelAudience,
      channelKind: channel.channelKind,
      channelName: channel.channelName,
      deliveryId,
      requestId: channel.requestId,
      requestTraceContext: channel.requestTraceContext,
    },
    idempotencyKey,
    input:
      session.hooks?.capturesInputs || session.hooks?.capturesContent
        ? payload === undefined
          ? { message: event.data.parts }
          : {
              context: payload.context,
              message: payload.message,
              outputSchema: payload.outputSchema,
              answers: payload.answers?.map(({ optionId, text }) => ({ optionId, text })),
            }
        : undefined,
    rootSessionId: session.rootSessionId ?? session.sessionId,
    sessionId: session.sessionId,
    traceSeed: ctx?.get(SessionTraceSeedKey),
    traceSessionId: session.traceSessionId,
    turnId,
    type: "delivery.consumed",
  };
}

export function createInstrumentationHandleEvent(
  input: CreateInstrumentationHandleEventInput,
): HandleEventFn | undefined {
  if (input.hooks === undefined) return input.handleEvent;
  if (input.handleEvent === undefined) return undefined;
  const { handleEvent, hooks } = input;
  return async (publication, messages) => {
    const startedAtMs = Date.now();
    const ctx = contextStorage.getStore();
    const before = ctx === undefined ? undefined : enteredView(ctx);
    let cancellation: { readonly error: unknown } | undefined;
    try {
      await handleEvent(publication, messages);
    } catch (error) {
      if (
        !isTurnCancellation(error) ||
        before === undefined ||
        ctx === undefined ||
        currentView(ctx).position <= before.position
      )
        throw error;
      cancellation = { error };
    }
    const published = eventsOf(publication);
    const committed =
      before !== undefined && published.some((e) => isTerminalType(e.type))
        ? cascade(before, published)
        : published;
    const view = before === undefined ? undefined : copyView(before);
    if (view !== undefined)
      for (const e of committed) foldReceivedEvent(view, { ...e, meta: { endOfLine: false } });
    const capturesInputs = hooks.capturesInputs ?? hooks.capturesContent ?? false;
    const capturesOutputs = hooks.capturesOutputs ?? hooks.capturesContent ?? false;
    const line: Line = {
      attemptScope: (place) => attemptScopeOf(input, place),
      turnScope: (turnId) =>
        turnScope({
          channelAudience: input.channelAudience,
          functionId: input.functionId,
          rootSessionId: input.rootSessionId,
          sessionId: input.sessionId,
          traceSessionId: input.traceSessionId,
          turnId,
        }),
      capturesInputs,
      capturesOutputs,
      capturesPrincipalIds:
        capturesInputs &&
        capturesOutputs &&
        shouldCaptureInstrumentationContent({
          audience: normalizeChannelAudience(input.channelAudience),
          environment: input.environment ?? "production",
        }),
      settledAtMs: ctx?.get(RuntimeActionSettlementTimesKey),
      startedAtMs,
      view: view ?? (ctx === undefined ? undefined : currentView(ctx)),
    };
    for (const event of committed) {
      if (input.relayed === true && !event.type.startsWith("interaction.")) continue;
      const delivery = deliveryEvent(event, ctx, input);
      if (delivery !== undefined) await hooks.publish(Object.freeze(delivery));
      const derived = derivedEventOf(event, line, input);
      if (derived !== undefined) await hooks.publish(Object.freeze(derived));
    }
    if (cancellation !== undefined) throw cancellation.error;
  };
}

function runAttempt(line: Line, runId: string | undefined): InstrumentationScope | undefined {
  const run = runId === undefined ? undefined : line.view?.runs[runId];
  if (run?.attempt === undefined) return undefined;
  return line.attemptScope({
    runId: run.runId,
    attempt: run.attempt,
    stepIndex: run.step,
    turnId: runTurn(line.view!, run.runId),
  });
}

function interactionAttempt(line: Line, row: InteractionRow): InstrumentationScope | undefined {
  const view = line.view!;
  const { subject } = row;
  if ("callId" in subject) {
    const call = view.calls[subject.callId];
    return call && runAttempt(line, callRun(view, call));
  }
  if ("taskId" in subject) {
    const task = view.tasks[subject.taskId];
    const call = task && view.calls[task.startedBy.callId];
    return call && runAttempt(line, callRun(view, call));
  }
  if (!("turnId" in subject)) return undefined;
  const runs = Object.values(view.runs).filter(
    (r) => r.attempt !== undefined && runTurn(view, r.runId) === subject.turnId,
  );
  return runs.length === 0 ? line.turnScope(subject.turnId) : runAttempt(line, runs.at(-1)?.runId);
}

const askedByChildSession = (view: SessionView, row: InteractionRow): boolean =>
  row.origin !== undefined &&
  (("callId" in row.subject && view.calls[row.subject.callId]?.capability.kind === "agent") ||
    row.origin.sessionId in view.children);

const failureOf = (
  outcome: string,
  error: { readonly message: string } | undefined,
  fallback: string,
) => (outcome === "failed" ? new Error(error?.message ?? fallback) : undefined);

function derivedEventOf(
  event: SessionEvent,
  line: Line,
  input: CreateInstrumentationHandleEventInput,
): InstrumentationEvent | undefined {
  const { sessionId } = input;
  const sessionKey = sessionIdempotencyKey(sessionId);
  switch (event.type) {
    case "session.started":
      return {
        agentName: input.agentName,
        channelAudience: input.channelAudience,
        channelKind: input.channelKind,
        idempotencyKey: sessionKey,
        parentLineage: input.parentLineage,
        parentTraceContext: input.parentTraceContext,
        rootSessionId: input.rootSessionId ?? sessionId,
        traceSessionId: input.traceSessionId,
        scheduleId: input.scheduleId,
        sessionId,
        title: input.title,
        type: "session.started",
      };
    case "session.ended": {
      const { cause, outcome } = event.data;
      return {
        error: failureOf(outcome, event.data.error, "The session failed."),
        idempotencyKey: sessionKey,
        outcome,
        sessionId,
        turnId:
          cause !== undefined && "turnId" in cause
            ? cause.turnId
            : line.view && Object.keys(line.view.turns).at(-1),
        type: "session.ended",
      };
    }
    case "turn.started": {
      const match = /^turn_(\d+)$/.exec(event.data.turnId);
      return {
        idempotencyKey: turnIdempotencyKey(sessionId, event.data.turnId),
        parentLineage: input.parentLineage,
        parentTraceContext: input.parentTraceContext,
        rootSessionId: input.rootSessionId ?? sessionId,
        traceSessionId: input.traceSessionId,
        sequence: match === null ? 0 : Number(match[1]),
        sessionId,
        turnId: event.data.turnId,
        type: "turn.started",
      };
    }
    case "turn.settled": {
      const { outcome, turnId } = event.data;
      return {
        error: failureOf(outcome, event.data.error, "The turn failed."),
        idempotencyKey: turnIdempotencyKey(sessionId, turnId),
        outcome,
        sessionId,
        turnId,
        type: "turn.settled",
      };
    }
    case "model.retried": {
      const scope = runAttempt(line, event.data.runId);
      return (
        scope && {
          error: new Error(event.data.error.message),
          idempotencyKey: attemptIdempotencyKey(scope),
          scope,
          type: "model.retried",
        }
      );
    }
    case "model.settled": {
      const scope = runAttempt(line, event.data.runId);
      if (scope === undefined) return;
      const { error, outcome } = event.data;
      const cancelled =
        outcome === "interrupted" &&
        scope.turnId !== undefined &&
        line.view?.turns[scope.turnId]?.outcome === "cancelled";
      return {
        error: error && new Error(error.message),
        idempotencyKey: attemptIdempotencyKey(scope),
        scope,
        outcome: cancelled ? "cancelled" : outcome,
        type: "model.settled",
      };
    }
    case "call.requested": {
      const row = line.view?.calls[event.data.callId];
      const scope = row && runAttempt(line, callRun(line.view!, row));
      if (scope === undefined) return;
      const { callId, capability, owner } = event.data;
      return {
        callId,
        ...("callId" in owner && { ownerCallId: owner.callId }),
        frameworkTool:
          capability.kind === "skill" || input.isFrameworkTool?.(capability.name) === true,
        idempotencyKey: actionIdempotencyKey(sessionId, scope.turnId, callId),
        input: line.capturesInputs ? event.data.input : undefined,
        capability,
        scope,
        startedAtMs: line.startedAtMs,
        toolName: capability.name,
        type: "call.requested",
      };
    }
    case "call.settled": {
      const { callId, outcome } = event.data;
      const row = line.view?.calls[callId];
      const scope = row && runAttempt(line, callRun(line.view!, row));
      if (scope === undefined) return;
      const error =
        outcome === "completed"
          ? undefined
          : event.data.error === undefined
            ? event.data.output
            : Object.assign(new Error(event.data.error.message), {
                code: event.data.error.code,
                name: event.data.error.name ?? "Error",
              });
      return {
        acceptedAtMs: line.settledAtMs?.[callId],
        cause: event.data.cause,
        error: line.capturesOutputs ? error : undefined,
        errorCode: event.data.error?.code,
        idempotencyKey: actionIdempotencyKey(sessionId, scope.turnId, callId),
        outcome,
        reason: event.data.reason,
        output: line.capturesOutputs && outcome === "completed" ? event.data.output : undefined,
        scope,
        type: "call.settled",
        taskId: row?.taskId,
        usage: row?.usage,
      };
    }
    case "interaction.opened": {
      const row = line.view?.interactions[event.data.interactionId];
      const scope = row && interactionAttempt(line, row);
      if (row === undefined || scope === undefined || askedByChildSession(line.view!, row)) return;
      const { request } = row;
      const call = askedCall(line.view!, row);
      return {
        call: call && { callId: call.callId, name: call.name },
        idempotencyKey: inputIdempotencyKey(sessionId, scope.turnId, row.interactionId),
        interactionId: row.interactionId,
        kind: request.kind,
        request: line.capturesOutputs
          ? {
              allowFreeform: request.allowFreeform,
              display: request.display,
              options: request.options,
              prompt: request.prompt,
              title: request.title,
            }
          : undefined,
        scope,
        signIn: request.signIn && { name: request.signIn.name },
        type: "interaction.opened",
      };
    }
    case "interaction.settled": {
      const row = line.view?.interactions[event.data.interactionId];
      const scope = row && interactionAttempt(line, row);
      if (row === undefined || scope === undefined || askedByChildSession(line.view!, row)) return;
      const answer = decidingAnswer(row);
      const cause = event.data.cause as Cause | undefined;
      const principal =
        cause !== undefined && "responseId" in cause
          ? responderOf(line.view!, cause.responseId)
          : undefined;
      return {
        answer:
          line.capturesInputs && answer !== undefined
            ? { optionId: answer.optionId, text: answer.text }
            : undefined,
        idempotencyKey: inputIdempotencyKey(sessionId, scope.turnId, row.interactionId),
        interactionId: row.interactionId,
        kind: row.request.kind,
        outcome: event.data.outcome,
        reason: authorizationReasonCode(event.data.reason),
        responder:
          principal &&
          instrumentationPrincipal(
            principal.type,
            line.capturesPrincipalIds ? principal.id : undefined,
          ),
        scope,
        type: "interaction.settled",
      };
    }
    default:
      return undefined;
  }
}
