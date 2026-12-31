import type { Runtime } from "#channel/types.js";
import {
  canReachLegacyHostedRun,
  type PreHostedAgentRunRecord,
} from "#backcompat/pre-1-28-hosted-agent/run-check.js";
import {
  readRequestLegacyAgentNames,
  scopeContinuationToken,
  scopeRuntimeContinuations,
} from "#execution/request-agent.js";
import { inactiveCommandResult } from "#execution/session-commands.js";
import { readWorkflowWorldRun } from "#hosts/runtime/workflow-run-reader.js";
import { isRunExpired, isRunNotFound } from "#shared/run-errors.js";

export { canReachLegacyHostedRun };
export { hydrateLegacyBundledSource } from "#backcompat/pre-1-28-hosted-agent/source.js";

export async function requestMayReachLegacyHostedRun(
  request: Request,
  sessionId: string,
  run?: PreHostedAgentRunRecord,
): Promise<boolean> {
  const legacyAgentNames = readRequestLegacyAgentNames(request);
  if (legacyAgentNames === undefined) return false;
  const target = run ?? (await readWorkflowWorldRun(sessionId, { resolveData: "none" }));
  return (
    target !== undefined &&
    (await canReachLegacyHostedRun({ legacyAgentNames, run: target, sessionId }))
  );
}

export async function isOwnedLegacyHostedSession(
  sessionId: string,
  legacyAgentNames: readonly string[],
): Promise<boolean> {
  if (legacyAgentNames.length === 0) return false;
  const run = await readWorkflowWorldRun(sessionId, { resolveData: "none" });
  if (run === undefined) return false;
  try {
    return await canReachLegacyHostedRun({ legacyAgentNames, run, sessionId });
  } catch (error) {
    if (isRunNotFound(error) || isRunExpired(error)) return false;
    throw error;
  }
}

export function scopeRuntimeContinuationsWithLegacyFallback(
  runtime: Runtime,
  agentId: string,
  legacyAgentNames: readonly string[],
): Runtime {
  const scopedRuntime = scopeRuntimeContinuations(runtime, agentId);
  const resolveOwnedLegacy = async (token: string) => {
    if (scopeContinuationToken(token, agentId) === token) return undefined;
    const legacy = await runtime.resolveContinuation(token);
    if (legacy === undefined) return undefined;
    return (await isOwnedLegacyHostedSession(legacy.sessionId, legacyAgentNames))
      ? legacy
      : undefined;
  };

  return {
    ...scopedRuntime,
    async resolveContinuation(token, options) {
      const found = await scopedRuntime.resolveContinuation(token, options);
      if (found !== undefined) return found;
      const legacy = await resolveOwnedLegacy(token);
      if (legacy === undefined) return undefined;
      return options?.runnable === true
        ? await runtime.resolveContinuation(token, options)
        : legacy;
    },
    async dispatchContinuation(dispatchInput) {
      const result = await scopedRuntime.dispatchContinuation(dispatchInput);
      if (result.status !== inactiveCommandResult(dispatchInput.command).status) return result;
      if ((await resolveOwnedLegacy(dispatchInput.continuationToken)) === undefined) return result;
      const successor = dispatchInput.successor;
      return await runtime.dispatchContinuation({
        ...dispatchInput,
        ...(successor !== undefined &&
          successor.continuationToken !== undefined &&
          successor.continuationToken !== "" && {
            successor: {
              ...successor,
              continuationToken: scopeContinuationToken(successor.continuationToken, agentId),
            },
          }),
      });
    },
  };
}
