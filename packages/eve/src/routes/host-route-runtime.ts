import type { Runtime } from "#channel/types.js";
import { collectLegacyAgentNames } from "#execution/request-agent.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { EveHostMode } from "#shared/host-mode.js";

export interface ProductionRouteData {
  readonly agentId?: string;
  readonly host?: EveHostMode;
  readonly kind: "production";
  readonly legacyAgentNames?: readonly string[];
  readonly sandboxScope: string;
}

export interface DevelopmentRouteData {
  readonly agentId?: string;
  readonly kind: "development";
  readonly appRoot: string;
}

export type HostRouteData = ProductionRouteData | DevelopmentRouteData;

export interface DevelopmentRouteBinding {
  readonly getAgent: () => SessionAgent;
  readonly runtime: Runtime;
}

export interface HostRouteRuntime {
  readonly data: HostRouteData;
  readonly development?: DevelopmentRouteBinding;
}

export function productionHostRouteRuntime(data: ProductionRouteData): HostRouteRuntime {
  return { data };
}

export function developmentHostRouteRuntime(
  data: DevelopmentRouteData,
  binding?: DevelopmentRouteBinding,
): HostRouteRuntime {
  return binding === undefined ? { data } : { data, development: binding };
}

export function isDevelopmentRouteRuntime(
  runtime: HostRouteRuntime,
): runtime is HostRouteRuntime & { readonly data: DevelopmentRouteData } {
  return runtime.data.kind === "development";
}

export function requireDevelopmentBinding(runtime: HostRouteRuntime): DevelopmentRouteBinding {
  if (runtime.data.kind !== "development" || runtime.development === undefined) {
    throw new Error("Development route handler requires an in-process development binding.");
  }
  return runtime.development;
}

export function resolveHostArtifactsSource(
  runtime: HostRouteRuntime,
): RuntimeCompiledArtifactsSource {
  if (runtime.data.kind === "development") {
    if (runtime.development !== undefined) {
      const source = runtime.development.getAgent().source;
      if (source !== undefined) return source;
    }
    return createDiskRuntimeCompiledArtifactsSource(runtime.data.appRoot, {
      ...(runtime.data.agentId !== undefined && { agentId: runtime.data.agentId }),
      sandboxAppRoot: runtime.data.appRoot,
    });
  }

  const bundled = readBundledCompiledArtifacts();
  if (bundled !== null) {
    const legacyAgentNames =
      runtime.data.agentId === undefined
        ? undefined
        : (runtime.data.legacyAgentNames ??
          collectLegacyAgentNames(bundled.agentConfig?.id ?? bundled.hostMetadata?.agentName));
    return createBundledRuntimeCompiledArtifactsSource(runtime.data.sandboxScope, {
      ...(runtime.data.agentId !== undefined && {
        agentId: runtime.data.agentId,
        ...(legacyAgentNames !== undefined && legacyAgentNames.length > 0 && { legacyAgentNames }),
      }),
    });
  }

  throw new Error("eve Nitro production requires bundled artifacts.");
}
