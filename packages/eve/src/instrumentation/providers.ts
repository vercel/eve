import type { InstrumentationProviderDefinition } from "#instrumentation/lifecycle.js";
import {
  isInstrumentationDisabled,
  isInstrumentationProvider,
  type InstrumentationProvider,
} from "#instrumentation/provider.js";
import {
  getInstrumentationRuntime,
  type InstrumentationRuntime,
} from "#instrumentation/runtime.js";
import {
  resolveEveEvaluationRunId,
  resolveInstrumentationEnvironment,
} from "#internal/application/dev-environment.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/workflow/development-world-protocol.js";
import { agentRuns, localTraces } from "#public/instrumentation/otel.js";
import { eveGlobal } from "#shared/eve-global.js";
import { installInstrumentationRuntime } from "#tracing/eve/install-instrumentation-runtime.js";
import {
  collectOtelPipeline,
  isOtelDeclaration,
  isOtelIntegration,
} from "#tracing/eve/otel-declaration.js";

export interface RegisteredInstrumentationProvider {
  readonly provider: InstrumentationProvider;
  readonly slot: string;
}

const providerRegistry = (): Map<string, InstrumentationProvider> =>
  eveGlobal("eve.harness-instrumentation-providers", () => new Map());

export function seedInstrumentationProviders(): void {
  const registry = providerRegistry();
  if (process.env.VERCEL_ENV === "preview" || process.env.VERCEL_ENV === "production")
    registry.set("agent-runs", agentRuns());
  if (process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV] !== undefined)
    registry.set("local", localTraces());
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
  if (!isInstrumentationProvider(input.value))
    throw new Error(
      `The default export of "instrumentation/${input.slot}" is not an instrumentation provider. Return the result of \`defineInstrumentation\` or \`disableInstrumentation\` from it.`,
    );
  if (Object.hasOwn(input.value, "capture"))
    throw new Error(
      `The instrumentation provider "instrumentation/${input.slot}" no longer supports \`capture\`. Use \`tracePolicy\` to configure content capture.`,
    );
  providerRegistry().set(input.slot, input.value);
  const runId = resolveEveEvaluationRunId();
  await input.value.setup?.({
    agentName: input.agentName,
    environment: resolveInstrumentationEnvironment(),
    evaluation: runId === undefined ? undefined : { runId },
    frameworkVersion: resolveInstalledPackageInfo().version,
  });
}

/** @internal */
export const getInstrumentationProviders = (): readonly RegisteredInstrumentationProvider[] =>
  [...providerRegistry()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slot, provider]) => ({ provider, slot }));

/** @internal */
export function finalizeInstrumentationProviders(input: {
  readonly serviceName: string;
}): InstrumentationRuntime {
  const registered = getInstrumentationProviders();
  const providers: InstrumentationProviderDefinition[] = registered
    .filter((e) => !isOtelDeclaration(e.provider) && !isOtelIntegration(e.provider))
    .map((e) => ({
      events: e.provider.events as InstrumentationProviderDefinition["events"],
      flush: e.provider.flush,
      name: e.slot,
      shutdown: e.provider.shutdown,
      stateNamespace: `authored:${e.slot}`,
      tracePolicy: e.provider.tracePolicy,
    }));
  const collected = collectOtelPipeline(registered.map((e) => e.provider));
  return installInstrumentationRuntime({
    collected,
    frameworkVersion: resolveInstalledPackageInfo().version,
    providers,
    runtimeContextResolvers: collected.runtimeContextResolvers,
    serviceName: input.serviceName,
  });
}

export async function shutdownInstrumentationProviders(): Promise<void> {
  await getInstrumentationRuntime()?.shutdown();
}
