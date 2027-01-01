import { AgentSpanIdGenerator } from "@vercel/agent-runs";
import { createLogger, formatError } from "#context/logging.js";
import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import type { InstrumentationProviderDefinition } from "#instrumentation/lifecycle.js";
import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import type { RuntimeContextResolver } from "#instrumentation/tracing/eve/otel-declaration.js";

const log = createLogger("tracing.install-instrumentation-runtime");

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
  const hooks = createInstrumentationHooks({ parallel: input.providers });
  let shutdown: Promise<void> | undefined;
  return registerInstrumentationRuntime({
    forceFlush: () => settleInstrumentationOperations(flushOperations),
    hooks,
    idGenerator: new AgentSpanIdGenerator(),
    memoryOperations:
      hooks.hasHandlers?.("memory.operation.started", "memory.operation.settled") ?? false,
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
