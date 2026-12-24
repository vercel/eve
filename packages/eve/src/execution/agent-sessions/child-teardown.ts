import { endRemoteSession } from "#execution/agent-sessions/remote-session.js";
import {
  agentSessionResetCommand,
  type OpenedAgentSession,
} from "#execution/agent-sessions/start.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { isHookNotFound } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";

export async function endOpenedWorkflowChildSessions(
  sessions: readonly OpenedAgentSession[],
): Promise<void> {
  await Promise.all(
    sessions.map(async (opened) => {
      try {
        if (opened.address.kind === "remote") {
          await endRemoteSession(opened.context, opened.address);
          return;
        }
        const token = sessionInboxHookToken(sessionCommandHookToken(opened.address.sessionId));
        await resumeRoutedHook(
          token,
          agentSessionResetCommand(`agent-session:teardown:${createUlid()}`),
        ).catch((error: unknown) => {
          if (!isHookNotFound(error)) throw error;
        });
      } catch {}
    }),
  );
}
