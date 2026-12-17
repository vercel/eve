import type { Session } from "#channel/session.js";
import { signInOf, type SignIn } from "#channel/sign-in.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { openSignIns } from "#protocol/session-projection/reader.js";
import { interaction, type Interaction } from "#protocol/session-projection/ui-selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

const RECENT_EVENTS_WINDOW = 500;

export async function findPendingAuthorization(
  session: Pick<Session, "stream">,
  matches: (signIn: SignIn) => boolean,
): Promise<SignIn | undefined> {
  const view = await sessionView(session, -RECENT_EVENTS_WINDOW);
  return openSignIns(view)
    .map((row) => signInOf(view, row.interactionId)!)
    .findLast(matches);
}

export async function findInteraction(
  session: Pick<Session, "stream">,
  interactionId: string,
): Promise<Interaction | undefined> {
  const recent = await sessionView(session, -RECENT_EVENTS_WINDOW);
  const hit = interaction(recent, interactionId);
  if (hit !== undefined && (hit.request.kind !== "approval" || hit.call !== undefined)) {
    return hit;
  }
  return interaction(await sessionView(session, 0), interactionId);
}

async function sessionView(
  session: Pick<Session, "stream">,
  startIndex: number,
): Promise<SessionView> {
  const view = emptySessionView();
  for await (const event of session.stream({ follow: false, startIndex })) {
    foldReceivedEvent(view, event);
  }
  return view;
}
