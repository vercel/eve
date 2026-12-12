import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { installInstrumentationRuntime } from "#instrumentation/tracing/eve/install-instrumentation-runtime.js";
import {
  collectOtelPipeline,
  isOtelDeclaration,
  isOtelIntegration,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import {
  getInstrumentationProviders,
  registerInstrumentationProvider,
  resolveInstrumentationFrameworkVersion,
  seedInstrumentationProviders,
  shutdownInstrumentationProviders,
  toInstrumentationProviderDefinition,
  type RegisteredInstrumentationProvider,
} from "#instrumentation/providers-bootstrap.js";

export {
  getInstrumentationProviders,
  registerInstrumentationProvider,
  seedInstrumentationProviders,
  shutdownInstrumentationProviders,
  type RegisteredInstrumentationProvider,
};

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
