import type { SessionAuthContext } from "#channel/types.js";
import { isRequestBoundToAgent, requestMayReachSessionAgent } from "#execution/request-agent.js";
import { isSessionOperator, readSessionMembers } from "#execution/session-members.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { createLogger, logError } from "#context/logging.js";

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
  const operator = isSessionOperator(caller);
  if (operator && !isRequestBoundToAgent(input.request)) return undefined;
  let members: Awaited<ReturnType<typeof readSessionMembers>>;
  try {
    members = await readSessionMembers(sessionId, { signal: input.request.signal });
  } catch (error) {
    const errorId = logError(log, "session access check failed", error, { sessionId });
    return Response.json(
      { error: "Session access could not be checked.", errorId, ok: false },
      { status: 503 },
    );
  }
  if (members.kind === "denied") return input.unavailable();
  const sessionAgent = members.kind === "members" ? members.agent : undefined;
  if (!requestMayReachSessionAgent(input.request, sessionAgent)) return input.unavailable();
  if (operator) return undefined;
  if (members.kind === "legacy") return undefined;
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
