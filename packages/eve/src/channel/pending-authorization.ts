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
  const view = await recentSessionView(session);
  return openSignIns(view)
    .map((row) => signInOf(view, row.interactionId)!)
    .findLast(matches);
}

export async function findRecentInteraction(
  session: Pick<Session, "stream">,
  interactionId: string,
): Promise<Interaction | undefined> {
  return interaction(await recentSessionView(session), interactionId);
}

async function recentSessionView(session: Pick<Session, "stream">): Promise<SessionView> {
  const view = emptySessionView();
  for await (const event of session.stream({ follow: false, startIndex: -RECENT_EVENTS_WINDOW })) {
    foldReceivedEvent(view, event);
  }
  return view;
}
