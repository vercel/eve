import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";

export async function activeServerSessionRuntime(): Promise<Runtime> {
  if (installedInProcessRuntime() === undefined) {
    await workflowRuns.loadCreateRuntime();
  }
  return activeSessionRuntime();
}
