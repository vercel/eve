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
import {
  collectOtelPipeline,
  isOtelDeclaration,
  isOtelIntegration,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/application/dev-environment.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { eveGlobal } from "#shared/eve-global.js";

export interface RegisteredInstrumentationProvider {
  readonly provider: InstrumentationProvider;
  readonly slot: string;
}

function providerRegistry(): Map<string, InstrumentationProvider> {
  return eveGlobal("eve.harness-instrumentation-providers", () => new Map());
}

export function seedInstrumentationProviders(): void {
  const registry = providerRegistry();
  if (process.env.VERCEL_ENV === "preview" || process.env.VERCEL_ENV === "production") {
    registry.set("agent-runs", agentRuns());
  }
  if (process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV] !== undefined) {
    registry.set("local", localTraces());
  }
}

/** @internal */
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

/** @internal */
export function getInstrumentationProviders(): readonly RegisteredInstrumentationProvider[] {
  return [...providerRegistry()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slot, provider]) => ({ provider, slot }));
}

/** @internal */
export async function finalizeInstrumentationProviders(input: {
  readonly serviceName: string;
}): Promise<InstrumentationRuntime> {
  const registered = getInstrumentationProviders();
  const providerDefinitions = registered
    .filter((entry) => !isOtelDeclaration(entry.provider) && !isOtelIntegration(entry.provider))
    .map(toProviderDefinition);
  const collected = collectOtelPipeline(registered.map((entry) => entry.provider));
  if (!collected.declared) {
    return installProviderOnlyInstrumentationRuntime({
      providers: providerDefinitions,
      runtimeContextResolvers: collected.runtimeContextResolvers,
    });
  }
  const { installInstrumentationRuntime } =
    await import("#instrumentation/tracing/eve/install-instrumentation-runtime.js");
  return installInstrumentationRuntime({
    collected,
    frameworkVersion: resolveInstalledPackageInfo().version,
    providers: providerDefinitions,
    runtimeContextResolvers: collected.runtimeContextResolvers,
    serviceName: input.serviceName,
  });
}

export async function shutdownInstrumentationProviders(): Promise<void> {
  await getInstrumentationRuntime()?.shutdown();
}

function toProviderDefinition(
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
