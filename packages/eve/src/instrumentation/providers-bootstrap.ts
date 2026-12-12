import type { InstrumentationProviderDefinition } from "#instrumentation/lifecycle.js";
import { installProviderOnlyInstrumentationRuntime } from "#instrumentation/non-otel-runtime.js";
import { agentRuns, localTraces } from "#instrumentation/otel.js";
import {
  isInstrumentationDisabled,
  isInstrumentationProvider,
  type InstrumentationProvider,
} from "#instrumentation/provider.js";
import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { getInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import { createInstrumentationSetupContext } from "#instrumentation/setup-context.js";
import { OTEL_DECLARATION, OTEL_INTEGRATION } from "#instrumentation/tracing/eve/otel-symbols.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/application/dev-environment.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { eveGlobal } from "#shared/eve-global.js";

export function shouldSeedLocalTraces(): boolean {
  return process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV] !== undefined;
}

export function resolveInstrumentationFrameworkVersion(): string {
  return resolveInstalledPackageInfo().version;
}

export interface RegisteredInstrumentationProvider {
  readonly provider: InstrumentationProvider;
  readonly slot: string;
}

export function providerRegistry(): Map<string, InstrumentationProvider> {
  return eveGlobal("eve.harness-instrumentation-providers", () => new Map());
}

function isOtelProvider(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<symbol, unknown>;
  return record[OTEL_DECLARATION] === true || record[OTEL_INTEGRATION] === true;
}

export function toInstrumentationProviderDefinition(
  entry: RegisteredInstrumentationProvider,
): InstrumentationProviderDefinition {
  return {
    events: entry.provider.events as InstrumentationProviderDefinition["events"],
    flush: entry.provider.flush,
    name: entry.slot,
    shutdown: entry.provider.shutdown,
    stateNamespace: `authored:${entry.slot}`,
    tracePolicy: entry.provider.tracePolicy,
  };
}

export function seedInstrumentationProviders(): void {
  const registry = providerRegistry();
  if (process.env.VERCEL_ENV === "preview" || process.env.VERCEL_ENV === "production") {
    registry.set("agent-runs", agentRuns());
  }
  if (shouldSeedLocalTraces()) {
    registry.set("local", localTraces());
  }
}

export async function registerInstrumentationProvider(input: {
  readonly agentName: string;
  readonly slot: string;
  readonly value: unknown;
}): Promise<void> {
  if (isInstrumentationDisabled(input.value)) {
    providerRegistry().delete(input.slot);
    return;
  }

  if (!isInstrumentationProvider(input.value)) {
    throw new Error(
      `The default export of "instrumentation/${input.slot}" is not an instrumentation provider. Return the result of \`defineInstrumentation\` or \`disableInstrumentation\` from it.`,
    );
  }

  if (Object.hasOwn(input.value, "capture")) {
    throw new Error(
      `The instrumentation provider "instrumentation/${input.slot}" no longer supports \`capture\`. Use \`tracePolicy\` to configure content capture.`,
    );
  }

  providerRegistry().set(input.slot, input.value);
  await input.value.setup?.(createInstrumentationSetupContext(input.agentName));
}

export function getInstrumentationProviders(): readonly RegisteredInstrumentationProvider[] {
  return [...providerRegistry()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slot, provider]) => ({ provider, slot }));
}

export async function finalizeInstrumentationProvidersAsync(input: {
  readonly serviceName: string;
}): Promise<InstrumentationRuntime> {
  const registered = getInstrumentationProviders();
  const hasOtel = registered.some((entry) => isOtelProvider(entry.provider));
  if (hasOtel) {
    const [{ collectOtelPipeline }, { installInstrumentationRuntime }] = await Promise.all([
      import("#instrumentation/tracing/eve/otel-declaration.js"),
      import("#instrumentation/tracing/eve/install-instrumentation-runtime.js"),
    ]);
    const providerDefinitions = registered
      .filter((entry) => !isOtelProvider(entry.provider))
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

  return installProviderOnlyInstrumentationRuntime({
    providers: registered.map(toInstrumentationProviderDefinition),
  });
}

export async function shutdownInstrumentationProviders(): Promise<void> {
  await getInstrumentationRuntime()?.shutdown();
}
