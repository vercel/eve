import { AuthKey, type Session, SessionIdKey, SessionKey } from "#context/keys.js";
import { buildSessionValue } from "#context/turn-authority.js";
import type { ContextReader } from "#context/key.js";
import type { HarnessSession } from "#harness/types.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";
import { activeTurnId, isBetweenTurns, turnPosition } from "#harness/session-machine/view.js";
import { projectionFor } from "#harness/session-machine/current.js";

export const sessionProvider = {
  key: SessionKey,
  create(
    ctx: ContextReader,
    session: Pick<HarnessSession, "state">,
    deliveryMetadata?: Session["turn"]["metadata"],
  ) {
    ctx.require(AuthKey);
    const proj = projectionFor(ctx, session.state);
    const emission = turnPosition(proj);
    const turnId = activeTurnId(emission);
    const metadata =
      proj.view.turns[turnId]?.metadata ?? (isBetweenTurns(proj) ? deliveryMetadata : undefined);

    return {
      value: buildSessionValue(ctx, {
        metadata,
        sequence: emission.sequence,
        sessionId: ctx.require(SessionIdKey),
        turnId,
      }),
    };
  },
} satisfies FrameworkContextProvider<Session>;
