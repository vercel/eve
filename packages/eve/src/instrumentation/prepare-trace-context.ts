import { createLogger, formatError } from "#context/logging.js";
import type { ContextAccessor, ContextReader } from "#context/key.js";
import type { StepInstrumentationPreambleInput } from "#harness/types.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";
import type {
  InstrumentationSessionStartedEvent,
  InstrumentationTraceSeed,
  InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import { sessionIdempotencyKey, turnIdempotencyKey } from "#instrumentation/idempotency.js";
import { SessionTraceSeedKey } from "#context/keys.js";

const log = createLogger("harness.prepare-trace-context");

export interface PrepareTurnTraceContextInput extends StepInstrumentationPreambleInput {
  readonly ctx?: ContextAccessor;
  readonly instrumentation?: {
    readonly prepareSessionTrace?: (
      event: InstrumentationSessionStartedEvent,
      ctx?: ContextReader,
    ) => Promise<InstrumentationTraceSeed>;
    readonly prepareTurnTrace?: (
      event: InstrumentationTurnStartedEvent,
      ctx?: ContextReader,
    ) => Promise<InstrumentationTraceSeed>;
  };
  readonly session: Omit<InstrumentationSessionStartedEvent, "idempotencyKey" | "type">;
  readonly principals?: Pick<
    InstrumentationTurnStartedEvent,
    "currentPrincipal" | "initiatorPrincipal"
  >;
}

export async function prepareTurnTraceContext(
  input: PrepareTurnTraceContextInput,
): Promise<TraceContext | undefined> {
  let prepared: InstrumentationTraceSeed | undefined;
  const { channelAudience, channelKind, channelType, traceSeed, ...session } = input.session;

  if (!input.sessionStarted && input.instrumentation?.prepareSessionTrace !== undefined) {
    try {
      const event: InstrumentationSessionStartedEvent = {
        ...session,
        channelAudience,
        channelKind,
        channelType,
        idempotencyKey: sessionIdempotencyKey(session.sessionId),
        traceSeed,
        type: "session.started",
      };
      prepared = await (input.ctx === undefined
        ? input.instrumentation.prepareSessionTrace(event)
        : input.instrumentation.prepareSessionTrace(event, input.ctx));
    } catch (error) {
      warn("session.started", error);
    }
  }

  if (input.turnId !== undefined && input.instrumentation?.prepareTurnTrace !== undefined) {
    try {
      const event: InstrumentationTurnStartedEvent = {
        ...session,
        ...input.principals,
        idempotencyKey: turnIdempotencyKey(session.sessionId, input.turnId),
        sequence: input.sequence,
        turnId: input.turnId,
        type: "turn.started",
      };
      prepared = await (input.ctx === undefined
        ? input.instrumentation.prepareTurnTrace(event)
        : input.instrumentation.prepareTurnTrace(event, input.ctx));
    } catch (error) {
      warn("turn.started", error);
    }
  }

  if (traceSeed === undefined && prepared?.decision !== undefined) {
    input.ctx?.set(SessionTraceSeedKey, prepared);
  }

  return input.traceContext ?? prepared;
}

function warn(boundary: string, error: unknown): void {
  log.warn("instrumentation trace preparation failed", {
    boundary,
    error: formatError(error),
  });
}
