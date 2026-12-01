import type { ActorAlarm, Actors } from "#execution/actors/types.js";
import {
  advanceToolRun,
  applyToolWakeEvent,
  createInitialToolJournal,
} from "#execution/portable-tools/advance.js";
import type {
  PortableToolHandler,
  PortableToolJournal,
  PortableToolWakeEvent,
  PortableWait,
} from "#execution/portable-tools/types.js";

export interface ToolRunActorState<TInput = unknown, TOutput = unknown> {
  readonly input: TInput;
  readonly journal: PortableToolJournal;
  readonly wait?: PortableWait;
  readonly status: "running" | "suspended" | "done" | "failed" | "cancelled";
  readonly output?: TOutput;
  readonly errorMessage?: string;
}

const MAX_CONTINUE_AS_NEW_PER_ACTIVATION = 16;

export async function activatePortableToolActor<TInput, TOutput>(options: {
  readonly actors: Actors;
  readonly actorId: string;
  readonly handler: PortableToolHandler<TInput, TOutput>;
  readonly initialInput?: TInput;
  readonly now?: () => number;
}): Promise<ToolRunActorState<TInput, TOutput>> {
  let finalState!: ToolRunActorState<TInput, TOutput>;

  await options.actors.activate<ToolRunActorState<TInput, TOutput>>(
    options.actorId,
    async (act) => {
      if (act.status === "completed" && act.state !== undefined) {
        finalState = act.state;
        return;
      }

      let state: ToolRunActorState<TInput, TOutput> = act.state ?? {
        input: options.initialInput as TInput,
        journal: createInitialToolJournal(),
        status: "running",
      };

      const envelopes = await act.readInbox(act.consumedThrough);
      let consumedThrough = act.consumedThrough;
      for (const envelope of envelopes) {
        consumedThrough = envelope.seq;
        if (envelope.kind === "cancel") {
          finalState = { ...state, wait: undefined, status: "cancelled" };
          await act.complete({ state: finalState, consumedThrough });
          return;
        }
        if (envelope.kind === "wake") {
          state = {
            ...state,
            journal: applyToolWakeEvent(state.journal, envelope.payload as PortableToolWakeEvent),
            wait: undefined,
            status: "running",
          };
        }
      }

      for (let hops = 0; hops < MAX_CONTINUE_AS_NEW_PER_ACTIVATION; hops += 1) {
        const result = await advanceToolRun({
          handler: options.handler,
          input: state.input,
          journal: state.journal,
          now: options.now,
        });

        if (result.kind === "done") {
          finalState = {
            ...state,
            journal: result.journal,
            wait: undefined,
            status: "done",
            output: result.output,
          };
          await act.complete({ state: finalState, consumedThrough });
          return;
        }

        if (result.kind === "failed") {
          finalState = {
            ...state,
            journal: result.journal,
            wait: undefined,
            status: "failed",
            errorMessage: result.error.message,
          };
          await act.complete({ state: finalState, consumedThrough });
          return;
        }

        if (result.kind === "continue-as-new") {
          state = {
            input: result.nextInput as TInput,
            journal: result.journal,
            status: "running",
          };
          await act.checkpoint({ state, consumedThrough, alarm: null });
          continue;
        }

        const alarm: ActorAlarm | null =
          result.wait.kind === "sleep" || result.wait.kind === "retry-step"
            ? { at: result.wait.wakeAt, token: result.wait.key }
            : null;
        finalState = {
          ...state,
          journal: result.journal,
          wait: result.wait,
          status: "suspended",
        };
        await act.checkpoint({ state: finalState, consumedThrough, alarm });
        return;
      }

      throw new Error(
        `Tool actor "${options.actorId}" exceeded ${MAX_CONTINUE_AS_NEW_PER_ACTIVATION} continueAsNew hops in one activation.`,
      );
    },
  );

  return finalState;
}

export async function wakePortableToolActor(
  actors: Actors,
  actorId: string,
  event: PortableToolWakeEvent,
): Promise<void> {
  await actors.deliver(actorId, { kind: "wake", payload: event });
}

export async function cancelPortableToolActor(actors: Actors, actorId: string): Promise<void> {
  await actors.deliver(actorId, { kind: "cancel", payload: null });
}
