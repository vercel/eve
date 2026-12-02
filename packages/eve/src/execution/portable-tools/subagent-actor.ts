import type { Actors } from "#execution/actors/types.js";

export interface SubagentActorCall {
  readonly callId: string;
  readonly prompt: string;
  readonly steer?: boolean;
}

export interface SubagentActorState {
  readonly subagentName: string;
  readonly childSessionId?: string;
  readonly status: "idle" | "running" | "cancelled";
  readonly activeCallId?: string;
  readonly pendingFollowUps: readonly SubagentActorCall[];
  readonly lastOutput?: string;
}

export interface SubagentSessionDriver {
  startChildSession(input: {
    readonly subagentName: string;
    readonly callId: string;
    readonly prompt: string;
  }): Promise<{ readonly childSessionId: string; readonly output: string }>;
  sendFollowUp(input: {
    readonly childSessionId: string;
    readonly callId: string;
    readonly prompt: string;
    readonly steer?: boolean;
  }): Promise<{ readonly output: string }>;
  cancelChildSession(childSessionId: string): Promise<void>;
}

export async function deliverSubagentCall(
  actors: Actors,
  actorId: string,
  call: SubagentActorCall,
): Promise<void> {
  await actors.deliver(actorId, {
    kind: call.steer ? "steer" : "call",
    payload: call,
  });
}

export async function cancelSubagentActor(actors: Actors, actorId: string): Promise<void> {
  await actors.deliver(actorId, { kind: "cancel", payload: null });
}

export async function activateSubagentActor(options: {
  readonly actors: Actors;
  readonly actorId: string;
  readonly subagentName: string;
  readonly driver: SubagentSessionDriver;
}): Promise<SubagentActorState> {
  let finalState!: SubagentActorState;

  await options.actors.activate<SubagentActorState>(options.actorId, async (act) => {
    let state: SubagentActorState = act.state ?? {
      subagentName: options.subagentName,
      status: "idle",
      pendingFollowUps: [],
    };

    if (act.status === "completed") {
      finalState = state;
      return;
    }

    const envelopes = await act.readInbox(act.consumedThrough);
    let consumedThrough = act.consumedThrough;
    const queue: SubagentActorCall[] = [...state.pendingFollowUps];

    for (const envelope of envelopes) {
      consumedThrough = envelope.seq;
      if (envelope.kind === "cancel") {
        if (state.childSessionId !== undefined) {
          await options.driver.cancelChildSession(state.childSessionId);
        }
        finalState = {
          ...state,
          status: "cancelled",
          activeCallId: undefined,
          pendingFollowUps: [],
        };
        await act.complete({ state: finalState, consumedThrough });
        return;
      }
      if (envelope.kind === "call" || envelope.kind === "steer") {
        queue.push(envelope.payload as SubagentActorCall);
      }
    }

    while (queue.length > 0) {
      const next = queue[0]!;
      state = {
        ...state,
        status: "running",
        activeCallId: next.callId,
        pendingFollowUps: [...queue],
      };
      await act.checkpoint({ state, consumedThrough });

      if (state.childSessionId === undefined) {
        const started = await options.driver.startChildSession({
          subagentName: state.subagentName,
          callId: next.callId,
          prompt: next.prompt,
        });
        queue.shift();
        state = {
          ...state,
          childSessionId: started.childSessionId,
          status: "idle",
          activeCallId: undefined,
          lastOutput: started.output,
          pendingFollowUps: [...queue],
        };
      } else {
        const followUp = await options.driver.sendFollowUp({
          childSessionId: state.childSessionId,
          callId: next.callId,
          prompt: next.prompt,
          steer: next.steer,
        });
        queue.shift();
        state = {
          ...state,
          status: "idle",
          activeCallId: undefined,
          lastOutput: followUp.output,
          pendingFollowUps: [...queue],
        };
      }
      await act.checkpoint({ state, consumedThrough });
    }

    finalState = state;
  });

  return finalState;
}
