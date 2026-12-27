import { context, trace } from "@opentelemetry/api";
import type { WorkflowRun, World } from "@workflow/world";
import { isAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";

export async function resolveCurrentDeploymentId(
  world: Pick<World, "getDeploymentId">,
): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0 && hosted !== "latest") return hosted;
  try {
    const id = (await world.getDeploymentId?.())?.trim();
    if (id !== undefined && id.length > 0 && id !== "latest") return id;
  } catch {}
  return undefined;
}

export async function withWorkflowStartContext<TResult>(
  callback: () => Promise<TResult>,
): Promise<TResult> {
  const activeContext = context.active();
  const workflowContext = isAgentTraceContext(activeContext)
    ? trace.deleteSpan(activeContext)
    : activeContext;
  return await context.with(workflowContext, callback);
}

export interface CapturedRunSeed {
  readonly createdAt: Date;
  readonly eventData?: {
    readonly deploymentId?: string;
    readonly encryptionPublicKey?: string;
    readonly executionContext?: Record<string, unknown>;
    readonly startHook?: { readonly hookId?: string; readonly token?: string };
    readonly workflowName?: string;
  };
  readonly runId: string;
  readonly specVersion?: number;
}

export interface CapturedRunCreation {
  readonly eventData?: CapturedRunSeed["eventData"];
  readonly run?: WorkflowRun;
  readonly specVersion?: number;
}

export function captureCreatedRun(
  world: World,
  onSeed?: (seed: CapturedRunSeed) => void,
): {
  readonly captured: () => CapturedRunCreation;
  readonly world: World;
} {
  let state: CapturedRunCreation = {};
  let emittedSeed = false;
  const emitSeed = (seed: CapturedRunSeed): void => {
    if (emittedSeed || onSeed === undefined) return;
    emittedSeed = true;
    onSeed(seed);
  };
  const wrapped = new Proxy(world, {
    get(target, key) {
      if (key === "queue" && typeof target.queue === "function") {
        const queue = target.queue;
        return async (...args: Parameters<World["queue"]>) => {
          const message = args[1] as
            | {
                readonly runId?: string;
                readonly runInput?: CapturedRunSeed["eventData"] & {
                  readonly specVersion?: number;
                };
              }
            | undefined;
          const result = await Reflect.apply(queue, target, args);
          if (
            typeof message?.runId === "string" &&
            message.runInput !== undefined &&
            message.runInput.startHook !== undefined
          ) {
            emitSeed({
              createdAt: new Date(),
              eventData: message.runInput,
              runId: message.runId,
              specVersion: message.runInput.specVersion,
            });
          }
          return result;
        };
      }
      if (key === "events" && target.events !== undefined) {
        const events = target.events;
        return new Proxy(events, {
          get(eventsTarget, eventsKey) {
            if (eventsKey === "create") {
              return async (...args: Parameters<World["events"]["create"]>) => {
                const request = args[1] as
                  | {
                      readonly eventData?: CapturedRunCreation["eventData"];
                      readonly eventType?: string;
                      readonly specVersion?: number;
                    }
                  | undefined;
                const result = await Reflect.apply(eventsTarget.create, eventsTarget, args);
                if (request?.eventType === "run_created") {
                  state = {
                    eventData: request.eventData,
                    run: result?.run,
                    specVersion: request.specVersion,
                  };
                  if (result?.run !== undefined) {
                    emitSeed({
                      createdAt:
                        result.run.createdAt instanceof Date
                          ? result.run.createdAt
                          : new Date(result.run.createdAt),
                      eventData: {
                        deploymentId: result.run.deploymentId,
                        encryptionPublicKey:
                          result.run.encryptionPublicKey ?? request.eventData?.encryptionPublicKey,
                        executionContext:
                          result.run.executionContext ?? request.eventData?.executionContext,
                        startHook: result.run.startHook ?? request.eventData?.startHook,
                        workflowName: result.run.workflowName,
                      },
                      runId: result.run.runId,
                      specVersion: result.run.specVersion ?? request.specVersion,
                    });
                  }
                }
                return result;
              };
            }
            const value: unknown = Reflect.get(eventsTarget, eventsKey, eventsTarget);
            return typeof value === "function" ? value.bind(eventsTarget) : value;
          },
        });
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { captured: () => state, world: wrapped };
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
