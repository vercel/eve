import { ConversationIdKey } from "#context/keys.js";
import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import type { InstrumentationProviderDefinition } from "#instrumentation/lifecycle.js";
import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import {
  installProviderOnlyInstrumentationRuntime,
  settleInstrumentationOperations,
} from "#instrumentation/non-otel-runtime.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { ContextAgentTraceStateStore } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { createAgentOtelInstrumentation } from "#instrumentation/tracing/eve/agent-otel-provider.js";
import {
  hasConversationRelease,
  type LocalTracesProcessor,
} from "#instrumentation/tracing/local/traces.js";
import type {
  CollectedOtel,
  RuntimeContextResolver,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import type {
  SpanProcessor,
  SpanProcessorOrName,
} from "#instrumentation/tracing/eve/otel-configuration.js";
import { otelTelemetry } from "@vercel/agent-runs";
import type { RegisteredOtelPipeline } from "#instrumentation/tracing/eve/otel-registration.js";
import { registerOtel } from "#instrumentation/tracing/eve/otel-registration.js";
import { eveOutputMapping } from "#instrumentation/tracing/eve/profile.js";
import { readConversationId } from "#context/conversation-identity.js";

export function installInstrumentationRuntime(input: {
  readonly collected: CollectedOtel;
  readonly frameworkVersion: string;
  readonly providers: readonly InstrumentationProviderDefinition[];
  readonly runtimeContextResolvers?: readonly RuntimeContextResolver[];
  readonly serviceName: string;
}): InstrumentationRuntime {
  if (!input.collected.declared) {
    return installProviderOnlyInstrumentationRuntime({
      providers: input.providers,
      runtimeContextResolvers: input.runtimeContextResolvers,
    });
  }

  const serialBefore: InstrumentationProviderDefinition[] = [];
  const serialAfter: InstrumentationProviderDefinition[] = [];
  const otelRuntime: RegisteredOtelPipeline = registerOtel({
    serviceName: input.serviceName,
    otel: input.collected.configuration,
  });
  const idGenerator = otelRuntime.idGenerator;
  const agentOtel = createAgentOtelInstrumentation({
    environment: resolveInstrumentationEnvironment(),
    frameworkVersion: input.frameworkVersion,
    telemetry: otelTelemetry({
      provider: otelRuntime.provider,
      tracerName: "eve.agent",
      tracerVersion: input.frameworkVersion,
      idGenerator,
      samplesTrace: otelRuntime.samplesTrace,
      mapping: eveOutputMapping(),
    }),
    idGenerator,
    recordInputs: true,
    recordOutputs: true,
    stateStore: new ContextAgentTraceStateStore(),
    tracePolicy: input.collected.settings.tracePolicy,
  });
  serialBefore.push({ ...agentOtel.hook, stateNamespace: "internal:otel" });
  const { decision, prepareSessionTrace, prepareTurnTrace, readTurnTraceContext, runInContext } =
    agentOtel;

  const releasable = input.collected.configuration.spanProcessors
    .filter(isSpanProcessor)
    .filter(hasConversationRelease);
  if (releasable.length > 0) serialAfter.push(sessionReleaseProvider(releasable));

  const allProviders = [...serialBefore, ...input.providers, ...serialAfter];
  const flushOperations: Array<() => void | PromiseLike<void>> = allProviders.flatMap((provider) =>
    provider.flush === undefined ? [] : [() => provider.flush?.()],
  );
  flushOperations.push(otelRuntime.forceFlush);
  let shutdown: Promise<void> | undefined;
  return registerInstrumentationRuntime({
    forceFlush: () => settleInstrumentationOperations(flushOperations),
    hooks: createInstrumentationHooks({
      parallel: input.providers,
      serialAfter,
      serialBefore,
    }),
    idGenerator,
    memoryOperations: true,
    otelSettings: input.collected.settings,
    ownsAgentSpans: true,
    prepareSessionTrace,
    prepareTurnTrace,
    readTurnTraceContext,
    decision,
    runtimeContextResolvers: input.runtimeContextResolvers,
    runInContext,
    samplesTrace: otelRuntime.samplesTrace,
    shutdown: () => {
      shutdown ??= (async () => {
        await settleInstrumentationOperations(
          allProviders.map((provider) => () => provider.shutdown?.()),
        );
        await settleInstrumentationOperations([otelRuntime.shutdown]);
      })();
      return shutdown;
    },
  });
}

function isSpanProcessor(processor: SpanProcessorOrName): processor is SpanProcessor {
  return processor !== "auto";
}

function sessionReleaseProvider(
  processors: readonly LocalTracesProcessor[],
): InstrumentationProviderDefinition {
  const release: NonNullable<
    NonNullable<InstrumentationProviderDefinition["events"]>["session.ended"]
  > = async (event, handlerCtx): Promise<void> => {
    const conversationId =
      readConversationId(handlerCtx.snapshot?.context.get(ConversationIdKey)) ?? event.sessionId;
    if (conversationId !== event.sessionId) return;
    await Promise.all(processors.map((processor) => processor.releaseConversation(conversationId)));
  };
  return {
    events: { "session.ended": release },
    name: "eve.conversation-release",
    stateNamespace: "internal:conversation-release",
  };
}
