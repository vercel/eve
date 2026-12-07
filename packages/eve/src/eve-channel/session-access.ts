import type { SessionAuthContext } from "#channel/types.js";
import { isSessionOperator, readSessionMembers } from "#execution/session-members.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { createLogger, logError } from "#internal/logging.js";

const log = createLogger("eve.channel.session-access");

export async function admitToSession(input: {
  readonly sessionAccess: EveChannelConfig["sessionAccess"];
  readonly request: Request;
  readonly sessionId: string;
  readonly caller: SessionAuthContext;
  readonly forwarded?: SessionAuthContext;
  readonly unavailable: () => Response;
}): Promise<Response | undefined> {
  const { caller, forwarded, sessionId } = input;
  if (isSessionOperator(caller)) return undefined;
  let members: Awaited<ReturnType<typeof readSessionMembers>>;
  try {
    members = await readSessionMembers(sessionId);
  } catch (error) {
    const errorId = logError(log, "session access check failed", error, { sessionId });
    return Response.json(
      { error: "Session access could not be checked.", errorId, ok: false },
      { status: 503 },
    );
  }
  if (members.kind === "legacy") return undefined;
  if (members.kind === "denied") return input.unavailable();
  if (members.includes(caller)) return undefined;
  if (forwarded !== undefined && members.includes(forwarded)) return undefined;
  if (input.sessionAccess === undefined) return input.unavailable();
  try {
    const allowed = await input.sessionAccess(caller, { request: input.request, sessionId });
    return allowed ? undefined : input.unavailable();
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
