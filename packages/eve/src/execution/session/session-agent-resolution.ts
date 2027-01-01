import {
  resolveHeldSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#execution/session/session-agent.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";

export async function resolveSessionAgent(
  reference: SessionAgentReference,
  options?: { readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig },
): Promise<SessionAgent> {
  switch (reference.kind) {
    case "bundle": {
      const { resolveSessionAgentFromSource } =
        await import("#execution/session/runtime-artifacts-source.js");
      return await resolveSessionAgentFromSource({
        compiledArtifactsSource: reference.source,
        ...(options?.dynamicSubagentAgentConfig !== undefined && {
          dynamicSubagentAgentConfig: options.dynamicSubagentAgentConfig,
        }),
        nodeId: reference.nodeId,
        origin: "serialized",
      });
    }
    case "runtime":
      return resolveHeldSessionAgent(reference.id);
  }
}
