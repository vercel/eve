import type { TurnStarted } from "#protocol/session-events/families/turn.js";
import { delivery } from "#protocol/session-projection/public-view.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";

export function startsReplyTurn(event: TurnStarted, view: SessionView): boolean {
  const { cause } = event.data;
  return "deliveryId" in cause && delivery(view, cause.deliveryId)?.reply === true;
}
