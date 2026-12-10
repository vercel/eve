import {
  AuthKey,
  ParentSessionKey,
  type Session,
  SessionIdKey,
  SessionKey,
  SessionPredecessorKey,
} from "#context/keys.js";
import { sessionAuthSummary } from "#context/turn-authority.js";
import type { ContextReader } from "#context/key.js";
import type { HarnessSession } from "#harness/types.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";
import { activeTurnId, turnPosition } from "#harness/session-machine/view.js";
import { projectionFor } from "#harness/session-machine/current.js";

export const sessionProvider = {
  key: SessionKey,
  create(ctx: ContextReader, session: Pick<HarnessSession, "state">) {
    ctx.require(AuthKey);
    const emission = turnPosition(projectionFor(ctx, session.state));
    const turnId = activeTurnId(emission);

    return {
      value: Object.freeze({
        auth: sessionAuthSummary(ctx, { fallbackInitiatorToCurrent: true }),
        parent: ctx.get(ParentSessionKey),
        predecessor: ctx.get(SessionPredecessorKey),
        sessionId: ctx.require(SessionIdKey),
        turn: { id: turnId, sequence: emission.sequence },
      }),
    };
  },
} satisfies FrameworkContextProvider<Session>;
