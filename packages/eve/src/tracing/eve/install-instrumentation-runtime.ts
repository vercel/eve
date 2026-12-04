import { contextStorage } from "#context/container.js";
import { ConversationIdKey } from "#context/keys.js";
import {
  createInstrumentationHooks,
  type InstrumentationProviderDefinition,
} from "#instrumentation/lifecycle.js";
import {
  registerInstrumentationRuntime,
  type InstrumentationRuntime,
} from "#instrumentation/runtime.js";
import { createLogger, formatError } from "#internal/logging.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import { ContextAgentTraceStateStore } from "#tracing/eve/agent-trace-context-store.js";
import { createAgentOtelInstrumentation } from "#tracing/eve/agent-otel-provider.js";
import { hasConversationRelease, type LocalTracesProcessor } from "#tracing/local/traces.js";
import type { CollectedOtel, RuntimeContextResolver } from "#tracing/eve/otel-declaration.js";
import type { SpanProcessor, SpanProcessorOrName } from "#tracing/eve/otel-configuration.js";
import { otelTelemetry } from "#compiled/@vercel/agent-runs/index.js";
import type { RegisteredOtelPipeline } from "#tracing/eve/otel-registration.js";
import { registerOtel } from "#tracing/eve/otel-registration.js";
import { eveOutputMapping } from "#tracing/eve/profile.js";
import { readConversationId } from "#shared/conversation-identity.js";

const log = createLogger("tracing.install-instrumentation-runtime");

export function installInstrumentationRuntime(input: {
  readonly collected: CollectedOtel;
  readonly frameworkVersion: string;
  readonly providers: readonly InstrumentationProviderDefinition[];
  readonly runtimeContextResolvers?: readonly RuntimeContextResolver[];
  readonly serviceName: string;
}): InstrumentationRuntime {
  const serialBefore: InstrumentationProviderDefinition[] = [];
  const serialAfter: InstrumentationProviderDefinition[] = [];
  let otelRuntime: RegisteredOtelPipeline | undefined;
  let prepareSessionTrace: InstrumentationRuntime["prepareSessionTrace"];
  let prepareTurnTrace: InstrumentationRuntime["prepareTurnTrace"];
  let readTurnTraceContext: InstrumentationRuntime["readTurnTraceContext"];
  let decision: InstrumentationRuntime["decision"];
  let runInContext: InstrumentationRuntime["runInContext"] = (_operation, execute) => execute();
  let idGenerator: AgentSpanIdGenerator;

  if (input.collected.declared) {
    otelRuntime = registerOtel({
      serviceName: input.serviceName,
      otel: input.collected.configuration,
    });
    idGenerator = otelRuntime.idGenerator;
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
    prepareSessionTrace = agentOtel.prepareSessionTrace;
    prepareTurnTrace = agentOtel.prepareTurnTrace;
    readTurnTraceContext = agentOtel.readTurnTraceContext;
    decision = agentOtel.decision;
    runInContext = agentOtel.runInContext;

    const releasable = input.collected.configuration.spanProcessors
      .filter(isSpanProcessor)
      .filter(hasConversationRelease);
    if (releasable.length > 0) serialAfter.push(sessionReleaseProvider(releasable));
  } else {
    idGenerator = new AgentSpanIdGenerator();
  }

  const allProviders = [...serialBefore, ...input.providers, ...serialAfter];
  const flushOperations: Array<() => void | PromiseLike<void>> = [];
  const providerShutdownOperations: Array<() => void | PromiseLike<void>> = [];
  for (const provider of allProviders) {
    if (provider.flush !== undefined) flushOperations.push(() => provider.flush?.());
    if (provider.shutdown !== undefined)
      providerShutdownOperations.push(() => provider.shutdown?.());
  }
  if (otelRuntime !== undefined) {
    flushOperations.push(otelRuntime.forceFlush);
  }
  let shutdown: Promise<void> | undefined;
  return registerInstrumentationRuntime({
    forceFlush: () => settleAll(flushOperations),
    hooks: createInstrumentationHooks({
      parallel: input.providers,
      serialAfter,
      serialBefore,
    }),
    idGenerator,
    memoryOperations: otelRuntime !== undefined || input.providers.some(hasMemoryOperationHandler),
    otelSettings: input.collected.declared ? input.collected.settings : undefined,
    ownsAgentSpans: otelRuntime !== undefined,
    prepareSessionTrace,
    prepareTurnTrace,
    readTurnTraceContext,
    decision,
    runtimeContextResolvers: input.runtimeContextResolvers,
    runInContext,
    samplesTrace: otelRuntime?.samplesTrace,
    shutdown: () => {
      shutdown ??= (async () => {
        await settleAll(providerShutdownOperations);
        if (otelRuntime !== undefined) await settleAll([otelRuntime.shutdown]);
      })();
      return shutdown;
    },
  });
}

function hasMemoryOperationHandler(provider: InstrumentationProviderDefinition): boolean {
  return (
    provider.events?.["memory.operation.started"] !== undefined ||
    provider.events?.["memory.operation.settled"] !== undefined
  );
}

function isSpanProcessor(processor: SpanProcessorOrName): processor is SpanProcessor {
  return processor !== "auto";
}

function sessionReleaseProvider(
  processors: readonly LocalTracesProcessor[],
): InstrumentationProviderDefinition {
  const release = async (event: { readonly sessionId: string }): Promise<void> => {
    const conversationId =
      readConversationId(contextStorage.getStore()?.get(ConversationIdKey)) ?? event.sessionId;
    if (conversationId !== event.sessionId) return;
    await Promise.all(processors.map((processor) => processor.releaseConversation(conversationId)));
  };
  return {
    events: { "session.ended": release },
    name: "eve.conversation-release",
    stateNamespace: "internal:conversation-release",
  };
}

async function settleAll(operations: readonly (() => void | PromiseLike<void>)[]): Promise<void> {
  if (operations.length === 0) return;
  const results = await Promise.allSettled(operations.map(async (run) => run()));
  for (const result of results) {
    if (result.status === "rejected") {
      log.warn("instrumentation drain failed", { error: formatError(result.reason) });
    }
  }
}
