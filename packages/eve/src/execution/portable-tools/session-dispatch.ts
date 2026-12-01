import type { Actors } from "#execution/actors/types.js";
import {
  activatePortableToolActor,
  wakePortableToolActor,
  type ToolRunActorState,
} from "#execution/portable-tools/actor-runner.js";
import type {
  PortableToolHandler,
  PortableToolWakeEvent,
} from "#execution/portable-tools/types.js";

export type ParentToolRunNotification =
  | {
      readonly kind: "tool-run.settled";
      readonly runId: string;
      readonly callId: string;
      readonly toolName: string;
      readonly status: "done" | "failed" | "cancelled";
      readonly output?: unknown;
      readonly errorMessage?: string;
    }
  | {
      readonly kind: "tool-run.ask";
      readonly runId: string;
      readonly callId: string;
      readonly toolName: string;
      readonly waitKey: string;
      readonly request: unknown;
    }
  | {
      readonly kind: "tool-run.agent";
      readonly runId: string;
      readonly callId: string;
      readonly toolName: string;
      readonly waitKey: string;
      readonly request: unknown;
    };

export interface DispatchPortableToolRunInput<TInput, TOutput> {
  readonly actors: Actors;
  readonly parentSessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly handler: PortableToolHandler<TInput, TOutput>;
  readonly input: TInput;
  readonly now?: () => number;
}

export function toolActorId(runId: string): string {
  return `tool:${runId}`;
}

export async function dispatchPortableToolRun<TInput, TOutput>(
  options: DispatchPortableToolRunInput<TInput, TOutput>,
): Promise<ToolRunActorState<TInput, TOutput>> {
  const state = await activatePortableToolActor({
    actors: options.actors,
    actorId: toolActorId(options.runId),
    handler: options.handler,
    initialInput: options.input,
    now: options.now,
  });
  await notifyParentSession(options, state);
  return state;
}

export async function resumePortableToolRun<TInput, TOutput>(
  options: Omit<DispatchPortableToolRunInput<TInput, TOutput>, "input"> & {
    readonly event: PortableToolWakeEvent;
  },
): Promise<ToolRunActorState<TInput, TOutput>> {
  const actorId = toolActorId(options.runId);
  await wakePortableToolActor(options.actors, actorId, options.event);
  const state = await activatePortableToolActor({
    actors: options.actors,
    actorId,
    handler: options.handler,
    now: options.now,
  });
  await notifyParentSession(options, state);
  return state;
}

async function notifyParentSession<TInput, TOutput>(
  options: Pick<
    DispatchPortableToolRunInput<TInput, TOutput>,
    "actors" | "parentSessionId" | "runId" | "callId" | "toolName"
  >,
  state: ToolRunActorState<TInput, TOutput>,
): Promise<void> {
  const parentActorId = `session:${options.parentSessionId}`;
  if (state.status === "done" || state.status === "failed" || state.status === "cancelled") {
    const notification: ParentToolRunNotification = {
      kind: "tool-run.settled",
      runId: options.runId,
      callId: options.callId,
      toolName: options.toolName,
      status: state.status,
      ...(state.status === "done" && { output: state.output }),
      ...(state.status === "failed" && { errorMessage: state.errorMessage }),
    };
    await options.actors.deliver(parentActorId, {
      kind: notification.kind,
      payload: notification,
    });
    return;
  }

  if (state.status === "suspended" && state.wait?.kind === "ask") {
    const notification: ParentToolRunNotification = {
      kind: "tool-run.ask",
      runId: options.runId,
      callId: options.callId,
      toolName: options.toolName,
      waitKey: state.wait.key,
      request: state.wait.request,
    };
    await options.actors.deliver(parentActorId, {
      kind: notification.kind,
      payload: notification,
    });
    return;
  }

  if (state.status === "suspended" && state.wait?.kind === "agent") {
    const notification: ParentToolRunNotification = {
      kind: "tool-run.agent",
      runId: options.runId,
      callId: options.callId,
      toolName: options.toolName,
      waitKey: state.wait.key,
      request: state.wait.request,
    };
    await options.actors.deliver(parentActorId, {
      kind: notification.kind,
      payload: notification,
    });
  }
}
