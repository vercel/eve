import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";

export async function activeServerSessionRuntime(): Promise<Runtime> {
  if (installedInProcessRuntime() === undefined) await import("#hosts/workflow/runtime.js");
  return activeSessionRuntime();
}
