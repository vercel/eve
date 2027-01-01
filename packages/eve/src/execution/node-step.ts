import type { Runtime } from "#channel/types.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  resolveRuntimeModelReference,
  type RuntimeModel,
  type RuntimeModelResolutionScope,
} from "#models/resolve-model.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";

export type CreateRuntime = (config: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly nodeId?: string;
}) => Runtime;

export interface RuntimeAgentIdentity {
  readonly id: string;
  readonly name?: string;
}

export function buildRuntimeIdentity(agent: RuntimeAgentIdentity): RuntimeIdentity {
  const packageInfo = resolveInstalledPackageInfo();
  const identity: RuntimeIdentity = {
    agentId: agent.id,
    agentName: agent.name,
    eveVersion: packageInfo.version,
  };
  const gitSha = process.env.VERCEL_GIT_COMMIT_SHA?.trim();
  const gitBranch = process.env.VERCEL_GIT_COMMIT_REF?.trim();
  const deployedAt = process.env.VERCEL_DEPLOYMENT_CREATED_AT?.trim();
  if (gitSha || gitBranch || deployedAt) {
    return {
      ...identity,
      build: {
        deployedAt: deployedAt || undefined,
        gitBranch: gitBranch || undefined,
        gitSha: gitSha || undefined,
      },
    };
  }
  return identity;
}

export function createRuntimeModelResolver(
  scope: RuntimeModelResolutionScope,
): (modelReference: Parameters<typeof resolveRuntimeModelReference>[0]) => Promise<RuntimeModel> {
  return (modelReference) => resolveRuntimeModelReference(modelReference, scope);
}
