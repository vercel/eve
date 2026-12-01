import { AgentSpanIdGenerator, otelTelemetry } from "#compiled/@vercel/agent-runs/index.js";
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
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { createLogger, formatError } from "#internal/logging.js";
import { readConversationId } from "#shared/conversation-identity.js";
import { createAgentOtelInstrumentation } from "#tracing/eve/agent-otel-provider.js";
import { ContextAgentTraceStateStore } from "#tracing/eve/agent-trace-context-store.js";
import type { SpanProcessor, SpanProcessorOrName } from "#tracing/eve/otel-configuration.js";
import type { CollectedOtel, RuntimeContextResolver } from "#tracing/eve/otel-declaration.js";
import { registerOtel, type RegisteredOtelPipeline } from "#tracing/eve/otel-registration.js";
import { eveOutputMapping } from "#tracing/eve/profile.js";
import { hasConversationRelease } from "#tracing/local/traces.js";

const log = createLogger("tracing.install-instrumentation-runtime");

async function settleAll(ops: readonly (() => void | PromiseLike<void>)[]): Promise<void> {
  for (const r of await Promise.allSettled(ops.map(async (fn) => fn())))
    if (r.status === "rejected")
      log.warn("instrumentation drain failed", { error: formatError(r.reason) });
}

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
  let agentOtel: ReturnType<typeof createAgentOtelInstrumentation> | undefined;
  let idGenerator: AgentSpanIdGenerator;

  if (input.collected.declared) {
    otelRuntime = registerOtel({
      serviceName: input.serviceName,
      otel: input.collected.configuration,
    });
    idGenerator = otelRuntime.idGenerator;
    agentOtel = createAgentOtelInstrumentation({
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

    const releasable = input.collected.configuration.spanProcessors
      .filter((p: SpanProcessorOrName): p is SpanProcessor => p !== "auto")
      .filter(hasConversationRelease);
    if (releasable.length > 0) {
      serialAfter.push({
        name: "eve.conversation-release",
        stateNamespace: "internal:conversation-release",
        events: {
          "session.ended": async (event: { readonly sessionId: string }) => {
            const cid =
              readConversationId(contextStorage.getStore()?.get(ConversationIdKey)) ??
              event.sessionId;
            if (cid === event.sessionId)
              await Promise.all(releasable.map((p) => p.releaseConversation(cid)));
          },
        },
      });
    }
  } else {
    idGenerator = new AgentSpanIdGenerator();
  }

  const allProviders = [...serialBefore, ...input.providers, ...serialAfter];
  let shutdown: Promise<void> | undefined;
  return registerInstrumentationRuntime({
    hooks: createInstrumentationHooks({ parallel: input.providers, serialAfter, serialBefore }),
    idGenerator,
    memoryOperations:
      otelRuntime !== undefined ||
      input.providers.some(
        (p) =>
          p.events?.["memory.operation.started"] !== undefined ||
          p.events?.["memory.operation.settled"] !== undefined,
      ),
    otelSettings: input.collected.declared ? input.collected.settings : undefined,
    ownsAgentSpans: otelRuntime !== undefined,
    prepareSessionTrace: agentOtel?.prepareSessionTrace,
    prepareTurnTrace: agentOtel?.prepareTurnTrace,
    readTurnTraceContext: agentOtel?.readTurnTraceContext,
    decision: agentOtel?.decision,
    runtimeContextResolvers: input.runtimeContextResolvers,
    runInContext: agentOtel?.runInContext ?? ((_op, execute) => execute()),
    samplesTrace: otelRuntime?.samplesTrace,
    forceFlush: async () => {
      await settleAll(allProviders.map((p) => () => p.flush?.()));
      if (otelRuntime !== undefined) await settleAll([otelRuntime.forceFlush]);
    },
    shutdown: () =>
      (shutdown ??= (async () => {
        await settleAll(allProviders.map((p) => () => p.shutdown?.()));
        if (otelRuntime !== undefined) await settleAll([otelRuntime.shutdown]);
      })()),
  });
}
