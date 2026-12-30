import type { SessionAuthContext } from "#channel/types.js";
import { canReachLegacyHostedRun } from "#backcompat/pre-1-28-hosted-agent/index.js";
import {
  isRequestBoundToAgent,
  readRequestLegacyHostedFallback,
  requestMayReachSessionAgent,
} from "#execution/request-agent.js";
import {
  isSessionOperator,
  readSessionMembers,
  SESSION_ADDRESS_UNRECORDED,
} from "#execution/session-members.js";
import type { EveChannelConfig, EveSessionChannelAddress } from "#eve-channel/types.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("eve.channel.session-access");

function parseChannelAddress(recorded: string): EveSessionChannelAddress | undefined {
  const separator = recorded.indexOf(":");
  if (separator <= 0 || separator === recorded.length - 1) return undefined;
  return { address: recorded.slice(separator + 1), channel: recorded.slice(0, separator) };
}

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
    members = await readSessionMembers(sessionId);
  } catch (error) {
    const errorId = logError(log, "session access check failed", error, { sessionId });
    return Response.json(
      { error: "Session access could not be checked.", errorId, ok: false },
      { status: 503 },
    );
  }
  if (members.kind === "denied") return input.unavailable();
  const sessionAgent = members.kind === "members" ? members.agent : undefined;
  if (!requestMayReachSessionAgent(input.request, sessionAgent)) {
    const legacyHosted = readRequestLegacyHostedFallback(input.request);
    if (
      legacyHosted === undefined ||
      members.run === undefined ||
      !(await canReachLegacyHostedRun({
        legacyAgentNames: legacyHosted.agentNames,
        run: members.run,
        sessionId,
      }))
    ) {
      return input.unavailable();
    }
  }
  if (operator) return undefined;
  if (members.kind === "legacy") return undefined;
  if (members.includes(caller)) return undefined;
  if (forwarded !== undefined && members.includes(forwarded)) return undefined;
  if (input.sessionAccess === undefined) return input.unavailable();
  if (members.address === SESSION_ADDRESS_UNRECORDED) return input.unavailable();
  const channelAddress =
    members.address === undefined ? undefined : parseChannelAddress(members.address);
  try {
    const allowed = await input.sessionAccess(caller, {
      ...(channelAddress !== undefined && { channelAddress }),
      request: input.request,
      sessionId,
    });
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
