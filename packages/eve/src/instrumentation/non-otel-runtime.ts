import { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import { createLogger, formatError } from "#context/logging.js";
import {
  createInstrumentationHooks,
  type InstrumentationProviderDefinition,
} from "#instrumentation/lifecycle.js";
import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import type { RuntimeContextResolver } from "#instrumentation/tracing/eve/otel-declaration.js";

const log = createLogger("tracing.install-instrumentation-runtime");

export function hasMemoryOperationHandler(provider: InstrumentationProviderDefinition): boolean {
  return (
    provider.events?.["memory.operation.started"] !== undefined ||
    provider.events?.["memory.operation.settled"] !== undefined
  );
}

export async function settleInstrumentationOperations(
  operations: readonly (() => void | PromiseLike<void>)[],
): Promise<void> {
  if (operations.length === 0) return;
  const results = await Promise.allSettled(operations.map(async (run) => run()));
  for (const result of results) {
    if (result.status === "rejected") {
      log.warn("instrumentation drain failed", { error: formatError(result.reason) });
    }
  }
}

export function installProviderOnlyInstrumentationRuntime(input: {
  readonly providers: readonly InstrumentationProviderDefinition[];
  readonly runtimeContextResolvers?: readonly RuntimeContextResolver[];
}): InstrumentationRuntime {
  const flushOperations: Array<() => void | PromiseLike<void>> = input.providers.flatMap(
    (provider) => (provider.flush === undefined ? [] : [() => provider.flush?.()]),
  );
  let shutdown: Promise<void> | undefined;
  return registerInstrumentationRuntime({
    forceFlush: () => settleInstrumentationOperations(flushOperations),
    hooks: createInstrumentationHooks({
      parallel: input.providers,
      serialAfter: [],
      serialBefore: [],
    }),
    idGenerator: new AgentSpanIdGenerator(),
    memoryOperations: input.providers.some(hasMemoryOperationHandler),
    otelSettings: undefined,
    ownsAgentSpans: false,
    runtimeContextResolvers: input.runtimeContextResolvers,
    runInContext: (_operation, execute) => execute(),
    shutdown: () => {
      shutdown ??= settleInstrumentationOperations(
        input.providers.map((provider) => () => provider.shutdown?.()),
      );
      return shutdown;
    },
  });
}
