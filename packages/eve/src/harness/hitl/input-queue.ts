import { transition, type Transition } from "#harness/session-machine/commit.js";
import { coalesceTurnInputs } from "#harness/messages.js";
import { type HarnessStepInput } from "#harness/types.js";
import { type TurnState, type SessionView } from "#harness/session-machine/view.js";

import { isEmptyInput } from "./delivery.js";

export function clearQueuedInput(view: SessionView): Transition {
  return transition({ events: [], turn: { ...view.turn, queued: undefined } });
}

export function queueInput(view: SessionView, input: HarnessStepInput | undefined): Transition {
  return transition({ events: [], turn: withQueued(view.turn, input) });
}

export function withQueued(turn: TurnState, queued: HarnessStepInput | undefined): TurnState {
  if (queued === undefined || isEmptyInput(queued)) return turn;
  return {
    ...turn,
    queued: turn.queued === undefined ? queued : coalesceTurnInputs(turn.queued, queued),
  };
}
