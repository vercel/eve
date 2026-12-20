import type { InstrumentationChannel } from "#shared/instrumentation-channel.js";

import type {
  ChannelInstrumentationProjection,
  SessionAuthContext,
  SessionParent,
} from "#channel/types.js";
import type { AlsContext } from "#context/container.js";
import { contextStorage } from "#context/container.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  InitiatorAuthKey,
  ParentSessionKey,
} from "#context/keys.js";
import type { StepInstrumentationRuntimeContextInput } from "#harness/types.js";
import type { RuntimeContextResolver } from "#instrumentation/tracing/eve/otel-declaration.js";
import { resolveInstrumentationProjection } from "#internal/instrumentation.js";
import { normalizeInstrumentationChannelKind } from "#shared/instrumentation-channel-kind.js";
import { createLogger, formatError } from "#context/logging.js";
import type {
  InstrumentationRuntimeContext,
  InstrumentationModelStartedInput,
} from "#instrumentation/public-types.js";
import { parseJsonValue, type JsonObject, type JsonValue } from "#shared/json.js";

const log = createLogger("harness.instrumentation-runtime-context");

export interface BuildTelemetryRuntimeContextInput extends StepInstrumentationRuntimeContextInput {
  readonly capturesContent: boolean;
  readonly context?: InstrumentationRuntimeContextSnapshot;
  readonly providerResolvers?: readonly RuntimeContextResolver[];
}

export interface InstrumentationRuntimeContextSnapshot {
  readonly channel?: ChannelInstrumentationProjection;
  readonly currentAuth: SessionAuthContext | null;
  readonly initiatorAuth: SessionAuthContext | null;
  readonly parent?: SessionParent;
}

export function snapshotInstrumentationRuntimeContext(
  context: AlsContext | undefined,
): InstrumentationRuntimeContextSnapshot {
  const currentAuth = context?.get(AuthKey) ?? null;
  return {
    channel: snapshotForInstrumentation(
      context?.get(ChannelInstrumentationKey),
      "channel.instrumentation",
    ),
    currentAuth: snapshotForInstrumentation(currentAuth, "session.auth.current") ?? null,
    initiatorAuth:
      snapshotForInstrumentation(
        context?.get(InitiatorAuthKey) ?? currentAuth,
        "session.auth.initiator",
      ) ?? null,
    parent: snapshotForInstrumentation(context?.get(ParentSessionKey), "session.parent"),
  };
}

export function buildTelemetryRuntimeContext(
  input: BuildTelemetryRuntimeContextInput,
): Record<string, unknown> | undefined {
  const hasProviderResolvers =
    input.providerResolvers !== undefined && input.providerResolvers.length > 0;
  if (!hasProviderResolvers) {
    return undefined;
  }

  if (input.emissionState.runId === undefined) {
    log.warn("cannot resolve instrumentation context without a model run");
    return undefined;
  }
  const providerRuntimeContext = resolveProviderRuntimeContext(input);

  return {
    ...providerRuntimeContext,
    "eve.environment": input.environment,
  };
}

function buildInstrumentationModelStartedInput(
  input: Omit<BuildTelemetryRuntimeContextInput, "environment">,
): InstrumentationModelStartedInput {
  const context = input.context ?? snapshotInstrumentationRuntimeContext(contextStorage.getStore());
  const projection = context.channel;
  let cachedModelInput: InstrumentationModelStartedInput["modelInput"] | undefined;

  return {
    channel: {
      kind: normalizeInstrumentationChannelKind(projection?.kind),
      metadata: snapshotForInstrumentation(projection?.metadata, "channel.metadata") ?? {},
    } as InstrumentationChannel,
    get modelInput() {
      if (cachedModelInput === undefined) {
        cachedModelInput = input.capturesContent
          ? (snapshotModelInput(input.modelInput) ?? {
              instructions: undefined,
              messages: [],
            })
          : { instructions: undefined, messages: [] };
      }
      return cachedModelInput;
    },
    session: {
      auth: projectSessionAuth(context),
      id: input.session.sessionId,
      parent: snapshotForInstrumentation(context.parent, "session.parent"),
    },
    run: { id: input.emissionState.runId!, attempt: input.attempt },
    turn:
      input.emissionState.turnId === undefined
        ? undefined
        : {
            id: input.emissionState.turnId,
            sequence: input.emissionState.sequence,
          },
  };
}

function filterAuthoredRuntimeContext(
  value: JsonObject,
  source: string,
): InstrumentationRuntimeContext | undefined {
  const runtimeContext: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.startsWith("eve.")) {
      log.warn("ignoring reserved instrumentation runtime context key", { key, source });
      continue;
    }
    runtimeContext[key] = entry;
  }

  return Object.keys(runtimeContext).length > 0 ? runtimeContext : undefined;
}

function resolveProviderRuntimeContext(
  input: BuildTelemetryRuntimeContextInput,
): InstrumentationRuntimeContext | undefined {
  const resolvers = input.providerResolvers;
  if (resolvers === undefined || resolvers.length === 0) {
    return undefined;
  }

  const merged: Record<string, JsonValue> = {};
  let contributed = false;

  for (const resolver of resolvers) {
    const source = "provider.runtimeContext";
    const invoke = () => {
      const stepStartedInput = buildInstrumentationModelStartedInput(input);
      return resolver(stepStartedInput);
    };
    const result = resolveInstrumentationProjection({
      invoke,
      log,
      source,
    });
    if (result === undefined) continue;

    const filtered = filterAuthoredRuntimeContext(result as JsonObject, source);
    if (filtered === undefined) continue;

    Object.assign(merged, filtered);
    contributed = true;
  }

  return contributed ? merged : undefined;
}

function projectSessionAuth(context: InstrumentationRuntimeContextSnapshot): {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
} {
  return {
    current: snapshotForInstrumentation(context.currentAuth, "session.auth.current") ?? null,
    initiator: snapshotForInstrumentation(context.initiatorAuth, "session.auth.initiator") ?? null,
  };
}

function encodeBytesBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function projectModelInputValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (value instanceof URL) return value.href;
  if (value instanceof Uint8Array) return encodeBytesBase64(value);
  if (value instanceof ArrayBuffer) return encodeBytesBase64(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return encodeBytesBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (seen.has(value)) throw new TypeError("Circular reference in modelInput");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => projectModelInputValue(entry, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = projectModelInputValue(entry, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function snapshotModelInput<T>(value: T): T | undefined {
  if (value === undefined) return undefined;
  try {
    return snapshotForInstrumentation(
      projectModelInputValue(value, new WeakSet()) as T,
      "modelInput",
    );
  } catch (error) {
    log.warn("dropping non-serializable instrumentation snapshot", {
      error: formatError(error),
      source: "modelInput",
    });
    return undefined;
  }
}

function snapshotForInstrumentation<T>(value: T, source: string): T | undefined {
  if (value === undefined) {
    return undefined;
  }

  try {
    const snapshot: unknown = parseJsonValue(value);
    return snapshot as T;
  } catch (error) {
    log.warn("dropping non-serializable instrumentation snapshot", {
      error: formatError(error),
      source,
    });
    return undefined;
  }
}
