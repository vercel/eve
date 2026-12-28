import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { resolveAgentRuntimeMode } from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";

const defaultWorldActorSlot = () =>
  eveGlobal<{ key?: string; runtime?: Runtime }>("eve.default-world-actor-runtime", () => ({}));

export async function activeServerSessionRuntime(): Promise<Runtime> {
  if (installedInProcessRuntime() === undefined) {
    const bundled = readBundledCompiledArtifacts();
    const mode = resolveAgentRuntimeMode(
      bundled?.hostMetadata?.runtime !== undefined
        ? { runtime: bundled.hostMetadata.runtime }
        : undefined,
    );
    if (mode === "world-actor") {
      const cacheKey =
        bundled === null ? "env" : `bundled:${bundled.hostMetadata?.agentName ?? ""}`;
      const slot = defaultWorldActorSlot();
      if (slot.runtime === undefined || slot.key !== cacheKey) {
        const createDualHostedRuntime = await workflowRuns.loadCreateDualHostedRuntime();
        slot.key = cacheKey;
        slot.runtime = createDualHostedRuntime(
          bundled === null
            ? {}
            : { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
        );
      }
      return slot.runtime;
    }
    await workflowRuns.loadCreateRuntime();
  }
  return activeSessionRuntime();
}
