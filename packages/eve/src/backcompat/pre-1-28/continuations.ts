import type { Runtime } from "#channel/types.js";
import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { SESSION_AGENT_ATTRIBUTE, unscopeContinuationToken } from "#execution/request-agent.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { hasLegacySessions, isPre128Version, ownsLegacySession } from "./owner.js";

export function withLegacyContinuations(
  scoped: Runtime,
  runtime: Runtime,
  agentId: string,
): Runtime {
  if (!hasLegacySessions(agentId)) return scoped;
  const legacy: Runtime["resolveContinuation"] = async (token, options) => {
    const address = unscopeContinuationToken(token, agentId);
    if (address.split(":", 1)[0]?.includes("@")) return undefined;
    const owner = await runtime.resolveContinuation(address);
    if (!owner || !ownsLegacySession(agentId, owner.sessionId)) return undefined;
    const run = await workflowRuns.readWorldRun(owner.sessionId, { resolveData: "none" });
    const attributes = run?.attributes;
    if (
      attributes?.[EVE_TYPE_ATTRIBUTE] !== "session" ||
      attributes[SESSION_AGENT_ATTRIBUTE] !== undefined ||
      !isPre128Version(attributes[EVE_VERSION_ATTRIBUTE])
    )
      return undefined;
    if (options?.runnable && !(await runtime.hasRunnableOwner?.(owner.sessionId))) return undefined;
    return owner;
  };
  return {
    ...scoped,
    async resolveContinuation(token, options) {
      return (await scoped.resolveContinuation(token, options)) ?? legacy(token, options);
    },
    async dispatchContinuation(input) {
      if (!(await scoped.resolveContinuation(input.continuationToken))) {
        const owner = await legacy(input.continuationToken);
        if (owner)
          return runtime.dispatchSession({ sessionId: owner.sessionId, command: input.command });
      }
      return scoped.dispatchContinuation(input);
    },
  };
}
