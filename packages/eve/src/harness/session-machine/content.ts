import { fact } from "#harness/facts.js";
import type { Commit } from "#harness/types.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import { commitOf, transition, type Transition } from "./commit.js";
import { activeTurnId, turnPosition, type SessionView } from "./view.js";

export function completeParts(
  parts: readonly FactOf<"content.completed">["data"][],
  scope?: { readonly turnId: string },
): Commit {
  return commitOf(
    parts.map((part) =>
      scope === undefined
        ? fact("content.completed", part)
        : { ...fact("content.completed", part), scope },
    ),
  );
}

export function postReply(view: SessionView, text: string): Transition {
  const turnId = activeTurnId(turnPosition(view.projection));
  const part = fact("content.completed", {
    kind: "text",
    partId: `${turnId}.reply`,
    phase: "reply",
    value: text,
  });
  return transition({
    events: [{ ...part, scope: { turnId } }],
    history: { append: [{ content: text, role: "assistant" }] },
    turn: view.turn,
  });
}
