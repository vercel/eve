import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { agentRuns, localTraces } from "#instrumentation/otel.js";
import { installInstrumentationRuntime } from "#instrumentation/tracing/eve/install-instrumentation-runtime.js";
import {
  collectOtelPipeline,
  isOtelDeclaration,
  isOtelIntegration,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import {
  getInstrumentationProviders,
  providerRegistry,
  registerInstrumentationProvider,
  resolveInstrumentationFrameworkVersion,
  shouldSeedLocalTraces,
  shutdownInstrumentationProviders,
  toInstrumentationProviderDefinition,
  type RegisteredInstrumentationProvider,
} from "#instrumentation/providers-bootstrap.js";

export {
  getInstrumentationProviders,
  registerInstrumentationProvider,
  shutdownInstrumentationProviders,
  type RegisteredInstrumentationProvider,
};

export function seedInstrumentationProviders(): void {
  const registry = providerRegistry();
  if (process.env.VERCEL_ENV === "preview" || process.env.VERCEL_ENV === "production") {
    registry.set("agent-runs", agentRuns());
  }
  if (shouldSeedLocalTraces()) {
    registry.set("local", localTraces());
  }
}

/** @internal */
export function finalizeInstrumentationProviders(input: {
  readonly serviceName: string;
}): InstrumentationRuntime {
  const registered = getInstrumentationProviders();
  const providerDefinitions = registered
    .filter((entry) => !isOtelDeclaration(entry.provider) && !isOtelIntegration(entry.provider))
    .map(toInstrumentationProviderDefinition);
  const collected = collectOtelPipeline(registered.map((entry) => entry.provider));
  return installInstrumentationRuntime({
    collected,
    frameworkVersion: resolveInstrumentationFrameworkVersion(),
    providers: providerDefinitions,
    runtimeContextResolvers: collected.runtimeContextResolvers,
    serviceName: input.serviceName,
  });
}
