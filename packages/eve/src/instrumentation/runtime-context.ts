import type { ModelMessage, SystemModelMessage } from "ai";
import type {
  ChannelInstrumentationProjection,
  SessionAuthContext,
  SessionParent,
} from "#channel/types.js";
import { contextStorage, type AlsContext } from "#context/container.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  InitiatorAuthKey,
  ParentSessionKey,
} from "#context/keys.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import {
  normalizeInstrumentationChannelKind,
  resolveInstrumentationProjection,
} from "#internal/instrumentation.js";
import { createLogger, formatError } from "#internal/logging.js";
import type { InstrumentationChannel } from "#public/channels/index.js";
import type { InstrumentationModelStartedInput } from "#public/instrumentation/index.js";
import { parseJsonValue, type JsonObject, type JsonValue } from "#shared/json.js";
import type { RuntimeContextResolver } from "#tracing/eve/otel-declaration.js";

const log = createLogger("harness.instrumentation-runtime-context");

export interface BuildTelemetryRuntimeContextInput {
  readonly attempt: number;
  readonly capturesContent: boolean;
  readonly context?: InstrumentationRuntimeContextSnapshot;
  readonly emissionState: TurnPosition;
  readonly environment: string;
  readonly modelInput: {
    readonly instructions: string | SystemModelMessage | readonly SystemModelMessage[] | undefined;
    readonly messages: readonly ModelMessage[];
  };
  readonly providerResolvers?: readonly RuntimeContextResolver[];
  readonly session: HarnessSession;
}

export interface InstrumentationRuntimeContextSnapshot {
  readonly channel?: ChannelInstrumentationProjection;
  readonly currentAuth: SessionAuthContext | null;
  readonly initiatorAuth: SessionAuthContext | null;
  readonly parent?: SessionParent;
}

function snap<T>(value: T, source: string): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parseJsonValue(value) as T;
  } catch (error) {
    log.warn("dropping non-serializable instrumentation snapshot", {
      error: formatError(error),
      source,
    });
    return undefined;
  }
}

export function snapshotInstrumentationRuntimeContext(
  ctx: AlsContext | undefined,
): InstrumentationRuntimeContextSnapshot {
  const currentAuth = ctx?.get(AuthKey) ?? null;
  return {
    channel: snap(ctx?.get(ChannelInstrumentationKey), "channel.instrumentation"),
    currentAuth: snap(currentAuth, "session.auth.current") ?? null,
    initiatorAuth:
      snap(ctx?.get(InitiatorAuthKey) ?? currentAuth, "session.auth.initiator") ?? null,
    parent: snap(ctx?.get(ParentSessionKey), "session.parent"),
  };
}

export function buildTelemetryRuntimeContext(
  input: BuildTelemetryRuntimeContextInput,
): Record<string, unknown> | undefined {
  if (!input.providerResolvers?.length) return undefined;
  if (input.emissionState.runId === undefined) {
    log.warn("cannot resolve instrumentation context without a model run");
    return undefined;
  }

  const merged: Record<string, JsonValue> = {};
  for (const resolver of input.providerResolvers) {
    const source = "provider.runtimeContext";
    const result = resolveInstrumentationProjection({
      log,
      source,
      invoke: () => {
        const ctx =
          input.context ?? snapshotInstrumentationRuntimeContext(contextStorage.getStore());
        const stepInput: InstrumentationModelStartedInput = {
          channel: {
            kind: normalizeInstrumentationChannelKind(ctx.channel?.kind),
            metadata: snap(ctx.channel?.metadata, "channel.metadata") ?? {},
          } as InstrumentationChannel,
          modelInput: input.capturesContent
            ? (snap(input.modelInput, "modelInput") ?? { instructions: undefined, messages: [] })
            : { instructions: undefined, messages: [] },
          session: {
            auth: { current: ctx.currentAuth, initiator: ctx.initiatorAuth },
            id: input.session.sessionId,
            parent: ctx.parent,
          },
          run: { id: input.emissionState.runId!, attempt: input.attempt },
          turn:
            input.emissionState.turnId === undefined
              ? undefined
              : { id: input.emissionState.turnId, sequence: input.emissionState.sequence },
        };
        return resolver(stepInput);
      },
    });
    if (result === undefined) continue;
    for (const [key, entry] of Object.entries(result as JsonObject)) {
      if (key.startsWith("eve.")) {
        log.warn("ignoring reserved instrumentation runtime context key", { key, source });
        continue;
      }
      merged[key] = entry;
    }
  }
  return { ...merged, "eve.environment": input.environment };
}
