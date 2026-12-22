import {
  responseLedger,
  responseOf,
  settleInteraction,
  standingAnswers,
} from "./interaction-ledger.js";
import { isInteractionExpired } from "./deadlines.js";
import { transition, type Transition } from "#harness/session-machine/commit.js";
import { limitDecision, type LimitAsk } from "#harness/hitl/budget-request.js";
import { interactionOpened } from "#harness/interaction-facts.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { type InteractionRow } from "#protocol/session-projection/tables.js";
import {
  ownOpenRequestIds,
  turnPosition,
  type SessionView,
} from "#harness/session-machine/view.js";

const INVALID_BUDGET_ANSWER = "The budget prompt takes Continue or Stop.";
export const BUDGET_EXPIRED_MESSAGE = "The budget continuation request expired.";

export function openLimit(
  view: SessionView,
): { readonly row: InteractionRow; readonly turnId?: string } | undefined {
  const own = ownOpenRequestIds(view);
  const tables = view.projection.view;
  const row = openRequests(tables).find(
    (open) => open.request.kind === "budget" && own.has(open.interactionId),
  );
  return row === undefined ? undefined : { row, turnId: interactionOwner(tables, row).turnId };
}

export function requestLimit(view: SessionView, ask: LimitAsk, expiresAt?: string): Transition {
  const { turnId } = turnPosition(view.projection);
  const request = expiresAt === undefined ? ask.request : { ...ask.request, expiresAt };
  return transition({
    events: [interactionOpened({ ...ask, request, subject: { turnId } })],
    turn: view.turn,
  });
}

export function settleLimit(
  view: SessionView,
  now?: number,
): Transition & {
  readonly limit?: { readonly granted: boolean };
} {
  const open = openLimit(view);
  const tables = view.projection.view;
  const interactionId = open?.row.interactionId;
  if (open === undefined || interactionId === undefined)
    return transition({ events: [], turn: view.turn });
  const answer = standingAnswers(tables).get(interactionId);
  const response = responseOf(interactionId, answer);
  const responses = responseLedger(tables);
  if (answer === undefined || response === undefined) {
    if (now === undefined || !isInteractionExpired(open.row, now))
      return transition({ events: [], turn: view.turn });
    const settled = settleInteraction(responses, interactionId, "expired", {
      reason: BUDGET_EXPIRED_MESSAGE,
    });
    return transition({
      events: [...responses.facts(), settled],
      limit: { granted: false },
      turn: view.turn,
    });
  }
  const granted = limitDecision(response);
  if (granted === undefined) {
    responses.settle(answer.responseId, "refused", INVALID_BUDGET_ANSWER);
    return transition({ events: responses.facts(), turn: view.turn });
  }
  const settled = settleInteraction(
    responses,
    interactionId,
    granted.granted ? "accepted" : "declined",
    { answer, response },
  );
  return transition({
    events: [...responses.facts(), settled],
    limit: granted,
    turn: view.turn,
  });
}
