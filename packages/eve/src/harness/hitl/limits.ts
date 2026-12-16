import {
  responseLedger,
  responseOf,
  settleInteraction,
  standingAnswers,
} from "./interaction-ledger.js";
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

export function requestLimit(view: SessionView, ask: LimitAsk): Transition {
  const { turnId } = turnPosition(view.projection);
  return transition({
    events: [interactionOpened({ ...ask, subject: { turnId } })],
    turn: view.turn,
  });
}

export function settleLimit(view: SessionView): Transition & {
  readonly limit?: { readonly granted: boolean };
} {
  const open = openLimit(view);
  const tables = view.projection.view;
  const interactionId = open?.row.interactionId;
  const answer =
    interactionId === undefined ? undefined : standingAnswers(tables).get(interactionId);
  const response = interactionId === undefined ? undefined : responseOf(interactionId, answer);
  if (
    open === undefined ||
    interactionId === undefined ||
    answer === undefined ||
    response === undefined
  )
    return transition({ events: [], turn: view.turn });
  const responses = responseLedger(tables);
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
