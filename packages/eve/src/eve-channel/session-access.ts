import type { SessionAuthContext } from "#channel/types.js";
import {
  isSessionOperator,
  MAX_SESSION_GRANTS,
  readSessionMembers,
  type SessionMembers,
} from "#execution/session-members.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { createLogger, logError } from "#internal/logging.js";

const log = createLogger("eve.channel.session-access");

export interface SessionAdmission {
  recordForwarded(): Promise<void>;
}

const ADMITTED: SessionAdmission = { recordForwarded: async () => {} };

export async function admitToSession(input: {
  readonly sessionAccess: EveChannelConfig["sessionAccess"];
  readonly request: Request;
  readonly sessionId: string;
  readonly caller: SessionAuthContext;
  readonly forwarded?: SessionAuthContext;
  readonly unavailable: () => Response;
}): Promise<SessionAdmission | Response> {
  const { caller, forwarded, sessionId } = input;
  const operator = isSessionOperator(caller);
  if (operator && forwarded === undefined) return ADMITTED;
  try {
    const members = await readSessionMembers(sessionId);
    if (members === undefined) return ADMITTED;
    if (operator || (await members.includes(caller))) {
      if (forwarded === undefined) return ADMITTED;
      if (!(await members.hasRoomFor(forwarded))) return sessionMembersFullResponse();
      return { recordForwarded: () => recordGrant(members, forwarded, sessionId) };
    }
    if (forwarded !== undefined && (await members.includes(forwarded))) return ADMITTED;
  } catch (error) {
    const errorId = logError(log, "session access check failed", error, { sessionId });
    return Response.json(
      { error: "Session access could not be checked.", errorId, ok: false },
      { status: 503 },
    );
  }
  if (input.sessionAccess === undefined) return input.unavailable();
  try {
    const allowed = await input.sessionAccess(caller, { request: input.request, sessionId });
    return allowed ? ADMITTED : input.unavailable();
  } catch (error) {
    const errorId = logError(log, "sessionAccess handler failed", error, {
      caller: caller.principalId,
      sessionId,
    });
    return Response.json(
      { error: "sessionAccess handler failed.", errorId, ok: false },
      { status: 500 },
    );
  }
}

async function recordGrant(
  members: SessionMembers,
  forwarded: SessionAuthContext,
  sessionId: string,
): Promise<void> {
  try {
    if (!(await members.grant(forwarded))) {
      log.warn("session grant landed past the limit and was not recorded", { sessionId });
    }
  } catch (error) {
    logError(log, "session grant could not be recorded", error, { sessionId });
  }
}

function sessionMembersFullResponse(): Response {
  return Response.json(
    {
      code: "session_members_full",
      error: `This session already has ${MAX_SESSION_GRANTS} forwarded principals beyond the ones that created it, so it can't admit another one.`,
      ok: false,
    },
    { status: 409 },
  );
}
