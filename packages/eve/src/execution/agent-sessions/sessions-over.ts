import { NonRetryableError } from "#shared/run-errors.js";
import { IDLE_ACTIVE_TURN, type ActiveTurnSnapshot } from "#shared/active-turn.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import type { SessionCommand, SessionCommandResult } from "#channel/types.js";
import {
  cancelRemoteSessionTurn,
  endRemoteSession,
  getRemoteSessionTurnState,
  sendRemoteSessionMessage,
  startRemoteSession,
} from "#execution/agent-sessions/remote-session.js";
import {
  agentSessionResetCommand,
  localAgentSendCommand,
  prepareLocalAgentSession,
  resolveAgentSessionStart,
  type AgentSessionSendInput,
  type LocalAgentSession,
  type OpenedAgentSession,
  type PreparedLocalAgentSession,
  type StartedAgentSession,
} from "#execution/agent-sessions/start.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { RunAgentSessions } from "#execution/run-host.js";
import { createLogger, logError } from "#context/logging.js";
import { agentDelegation } from "#instrumentation/tracing/eve/delegation.js";

const log = createLogger("execution.agent-sessions");

export interface LocalAgentSessions {
  start(
    prepared: PreparedLocalAgentSession,
    opening: { readonly context: AgentSessionContext; readonly key: string },
  ): Promise<StartedAgentSession>;
  command<TCommand extends SessionCommand>(
    session: LocalAgentSession,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>>;
  commandLate(sessionId: string, command: SessionCommand): Promise<void>;
  getTurnState?(sessionId: string): Promise<ActiveTurnSnapshot>;
}

export interface RemoteAgentAccess {
  callbackBaseUrl(): string;
}

export interface AgentSessionsHost {
  readonly local: LocalAgentSessions;
  readonly remote: RemoteAgentAccess | undefined;
  deliveryId(
    kind: "cancel" | "reset" | "send",
    sessionId: string,
    send?: AgentSessionSendInput,
  ): string;
}

export function isSessionEndedError(error: unknown): boolean {
  if (SessionNotActiveError.is(error)) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("its session ended") ||
    message.includes("session ended") ||
    message.includes("is no longer running")
  );
}

export function agentSessionsOver(host: AgentSessionsHost): RunAgentSessions {
  const { local } = host;
  const remoteAccess = (name: string): RemoteAgentAccess => {
    if (host.remote !== undefined) return host.remote;
    throw new NonRetryableError(
      `Agent "${name}" is remote, and this host can't reach remote agents yet. Run the agent with \`eve dev\` or deploy it.`,
    );
  };
  const end = async (opened: OpenedAgentSession): Promise<void> => {
    const { address, context } = opened;
    try {
      if (address.kind === "remote") {
        await endRemoteSession(context, address);
        return;
      }
      await local.command(
        { ...opened, address },
        agentSessionResetCommand(host.deliveryId("reset", address.sessionId)),
      );
    } catch (error) {
      logError(log, "failed to end an agent session", error, {
        name: address.name,
        sessionId: address.sessionId,
      });
    }
  };
  return {
    async open(input) {
      const start = await resolveAgentSessionStart(input);
      const { target } = start;
      const execute = () =>
        target.kind === "remote"
          ? startRemoteSession(
              { ...start, target },
              {
                callbackBaseUrl: remoteAccess(start.agentName).callbackBaseUrl(),
                operationId: `agent-session:${start.key}`,
              },
            )
          : local.start(prepareLocalAgentSession({ ...start, target }), start);
      return await agentDelegation.resume(
        { context: input.context, agentName: start.agentName },
        execute,
      );
    },
    async send(input) {
      const { address } = input;
      const deliveryId = host.deliveryId("send", address.sessionId, input);
      if (address.kind === "remote") {
        return await sendRemoteSessionMessage({ ...input, address }, deliveryId);
      }
      const result = await local
        .command({ ...input, address }, localAgentSendCommand({ ...input, address }, deliveryId))
        .catch((error: unknown) => {
          if (!SessionStrandedError.is(error)) throw error;
          throw new NonRetryableError(
            `Agent "${address.name}" can no longer receive messages: ${error.message}`,
            { cause: error },
          );
        });
      if (result.status !== "accepted") {
        throw new NonRetryableError(
          `Agent "${address.name}" can no longer receive messages; its session ended.`,
        );
      }
      return { deliveryId, sessionId: result.sessionId };
    },
    async status(opened) {
      const { address, context, steeredBy } = opened;
      if (address.kind === "remote") {
        return await getRemoteSessionTurnState(context, address, { steeredBy });
      }
      if (local.getTurnState !== undefined) {
        return await local.getTurnState(address.sessionId);
      }
      return IDLE_ACTIVE_TURN;
    },
    async cancelTurn(opened) {
      const { address, context, steeredBy, turnId } = opened;
      try {
        if (address.kind === "remote") {
          await cancelRemoteSessionTurn(context, address, { steeredBy, turnId });
          return;
        }
        await local.command(
          { ...opened, address },
          {
            deliveryId: host.deliveryId("cancel", address.sessionId),
            kind: "cancel",
            ...(turnId !== undefined && { turnId }),
          },
        );
      } catch (error) {
        if (error instanceof NonRetryableError) throw error;
        logError(log, "failed to cancel an agent session turn", error, {
          name: address.name,
          sessionId: address.sessionId,
        });
      }
    },
    async end({ sessions }) {
      await Promise.all(sessions.map(end));
    },
    async stopLate(opened) {
      if (opened.address.kind === "remote") {
        await end(opened);
        return;
      }
      const { sessionId } = opened.address;
      try {
        await local.commandLate(
          sessionId,
          agentSessionResetCommand(host.deliveryId("reset", sessionId)),
        );
      } catch (error) {
        logError(log, "could not stop late child; cleanup is best effort", error, { sessionId });
      }
    },
  };
}
