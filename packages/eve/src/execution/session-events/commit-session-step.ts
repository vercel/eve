import { readDurableSession } from "#execution/durable-session-store.js";
import {
  commitTransitions,
  saveTransition,
  sessionView,
  type Transition,
} from "#harness/session-machine/commit.js";
import {
  storedProjection,
  type SessionView as MachineView,
} from "#harness/session-machine/view.js";

import { type SessionEventOrigin } from "./session-publisher.js";
import {
  publishFromSessionStep,
  restoreSessionStep,
  type PublishedSessionEvents,
  type RestoredSessionStep,
  type SessionStepState,
} from "./session-step.js";

export async function commitSessionStep(
  target: SessionStepState | RestoredSessionStep,
  decide: (view: MachineView) => readonly Transition[],
  options: {
    readonly origin: SessionEventOrigin;
    readonly cancelTurn?: () => void;
    readonly inputSource?: string;
  },
): Promise<PublishedSessionEvents> {
  const { state } =
    "ctx" in target ? target.durableSession : readDurableSession(target.sessionState);
  const view = sessionView(storedProjection(state), state);
  const transitions = decide(view);
  if (
    (transitions.length > 1 && transitions.some((transition) => transition.turn !== view.turn)) ||
    transitions.filter((transition) => transition.signIns !== undefined).length > 1
  ) {
    throw new Error("A transition batch must not overlap turn or sign-in snapshots.");
  }
  if ("ctx" in target) return await commit(target, transitions, options);
  if (transitions.every((transition) => changesNothing(view, transition))) {
    return { serializedContext: target.serializedContext, sessionState: target.sessionState };
  }
  return await commit(await restoreSessionStep(target), transitions, options);
}

async function commit(
  restored: RestoredSessionStep,
  transitions: readonly Transition[],
  options: {
    readonly origin: SessionEventOrigin;
    readonly inputSource?: string;
    readonly cancelTurn?: () => void;
  },
): Promise<PublishedSessionEvents> {
  const { published } = await publishFromSessionStep(restored, {
    inputSource: options.inputSource,
    cancelTurn: options.cancelTurn,
    origin: options.origin,
    async publish(emit) {
      const committed = commitTransitions(transitions);
      if (committed.length > 0) await emit(committed);
    },
    updateSession: (session) => ({
      session: transitions.reduce((next, transition) => saveTransition(next, transition), session),
    }),
  });
  return published;
}

function changesNothing(view: MachineView, transition: Transition): boolean {
  return (
    transition.turn === view.turn &&
    transition.events.length === 0 &&
    transition.signIns === undefined &&
    transition.relays === undefined &&
    transition.history === undefined
  );
}
