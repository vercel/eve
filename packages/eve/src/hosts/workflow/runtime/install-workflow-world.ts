import type { World } from "#compiled/@workflow/world/index.js";
import { getWorld, setWorld } from "#hosts/workflow/runtime/runtime.js";
import { toErrorMessage } from "#shared/errors.js";
import { reconnectAbortStreams } from "#hosts/workflow/runtime/reconnect-abort-streams.js";
import { guardStrandedSessionReplay } from "#hosts/workflow/session-inbox/stranded-replay-guard.js";
import { detachLoopbackQueueTraceContext } from "#hosts/workflow/runtime/local-world-trace-context.js";
import {
  validateWorkflowWorld,
  type ValidateWorkflowWorldInput,
} from "#hosts/workflow/runtime/validate-world.js";
import { registerWorkflowWorldCloser } from "#hosts/workflow/world-lifecycle.js";
import {
  extendByWorkflowShutdownGrace,
  resolveWorkflowRole,
  WORLD_POSTGRES_PACKAGE,
} from "#shared/postgres-chart.js";

export async function installWorkflowWorld(input: ValidateWorkflowWorldInput): Promise<void> {
  if (input.packageName === WORLD_POSTGRES_PACKAGE) resolveWorkflowRole();
  validateWorkflowWorld(input);
  const world = detachLoopbackQueueTraceContext(
    reconnectAbortStreams(guardStrandedSessionReplay(input.world)),
  );
  setWorld(world);
  try {
    await getWorld();
    await world.start?.();
  } catch (error) {
    setWorld(undefined);
    await closeWorld(world);
    throw error;
  }
  installedWorld = world;
  registerWorkflowWorldCloser(closeWorkflowWorld);
}

let installedWorld: World | undefined;

const WORKFLOW_WORLD_CLOSE_TIMEOUT_MS = 5_000;

async function closeWorld(world: World | undefined): Promise<void> {
  if (world?.close === undefined) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error("[eve] Workflow world close timed out; continuing shutdown.");
      resolve();
    }, extendByWorkflowShutdownGrace(WORKFLOW_WORLD_CLOSE_TIMEOUT_MS));
    timer.unref?.();
  });
  try {
    await Promise.race([world.close(), timedOut]);
  } catch (error) {
    console.error(`[eve] failed to close the Workflow world: ${toErrorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeWorkflowWorld(): Promise<void> {
  const world = installedWorld;
  installedWorld = undefined;
  await closeWorld(world);
}
