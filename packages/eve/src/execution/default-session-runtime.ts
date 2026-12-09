import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";

export async function activeServerSessionRuntime(): Promise<Runtime> {
  if (installedInProcessRuntime() === undefined) await import("#execution/workflow-runtime.js");
  return activeSessionRuntime();
}
