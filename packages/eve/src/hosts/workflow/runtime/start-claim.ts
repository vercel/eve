import { context, trace } from "@opentelemetry/api";
import type { World } from "@workflow/world";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  getWorld,
  start,
  type Run,
  type StartOptionsWithoutDeploymentId,
  type WorkflowFunction,
  type WorkflowMetadata,
} from "#hosts/workflow/runtime/runtime.js";
import { currentEveVersion } from "#hosts/workflow/session-inbox/runnable-owner.js";
import { isAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";

export type StartClaim = (runId: string) => NonNullable<StartOptionsWithoutDeploymentId["hook"]>;

export async function withWorkflowStartContext<TResult>(
  callback: () => Promise<TResult>,
): Promise<TResult> {
  const activeContext = context.active();
  const workflowContext = isAgentTraceContext(activeContext)
    ? trace.deleteSpan(activeContext)
    : activeContext;
  return await context.with(workflowContext, callback);
}

export async function startWorkflowOnDeployment<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  deploymentId: string,
  options?: StartOptionsWithoutDeploymentId,
  claim?: StartClaim,
): Promise<Run<unknown> | Run<TResult>> {
  return await withWorkflowStartContext(async () => {
    if (deploymentId.length === 0 || deploymentId === "latest") {
      throw new Error("Workflow starts require an exact deployment id.");
    }
    const startOptions = {
      ...options,
      allowReservedAttributes: true,
      attributes: { ...options?.attributes, [EVE_VERSION_ATTRIBUTE]: currentEveVersion() },
      deploymentId,
    };
    if (claim === undefined) return await start(workflow, args, startOptions);
    const pinned = pinRunId(options?.world ?? (await getWorld()), startOptions);
    const run = await start(workflow, args, {
      ...startOptions,
      hook: claim(pinned.runId),
      world: pinned.world,
    });
    if (run.runId !== pinned.runId) {
      await run.cancel().catch(() => {});
      throw new Error(
        `Workflow started run "${run.runId}" instead of the pinned "${pinned.runId}", so its claimed hook names the wrong run.`,
      );
    }
    return run;
  });
}

export function assertStartClaims(world: World): void {
  if (world.capabilities?.atomicStartHook?.active === true) return;
  throw new Error(
    "The configured Workflow world does not support atomic start hooks, which eve needs to start a session. Use the local world, Vercel Workflow, or @workflow/world-postgres 5.1.1 or later.",
  );
}

export function pinRunId(
  world: World,
  options: Readonly<Record<string, unknown>>,
): { readonly runId: string; readonly world: World } {
  const bareId = world.createRunId?.(options) ?? monotonicUlid();
  const pinned = new Proxy(world, {
    get(target, key) {
      if (key === "createRunId") return () => bareId;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { runId: `wrun_${bareId}`, world: pinned };
}

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = -1;
let lastRandom: number[] = [];

function monotonicUlid(): string {
  const now = Date.now();
  if (now > lastTime) {
    lastTime = now;
    lastRandom = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte & 31);
  } else {
    for (let index = 15; index >= 0; index--) {
      if (lastRandom[index]! < 31) {
        lastRandom[index]! += 1;
        break;
      }
      lastRandom[index] = 0;
    }
  }
  let time = "";
  for (let rest = lastTime, digit = 0; digit < 10; digit++, rest = Math.floor(rest / 32)) {
    time = ULID_ALPHABET[rest % 32] + time;
  }
  return time + lastRandom.map((digit) => ULID_ALPHABET[digit]).join("");
}
