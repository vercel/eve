import { createHash } from "node:crypto";
import { getStepMetadata, getWorkflowMetadata } from "@workflow/core";
import { ContextContainer, contextStorage } from "#context/container.js";
import {
  agentSessionsOver,
  type LocalAgentSessions,
} from "#execution/agent-sessions/sessions-over.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import type {
  AgentSessionMessage,
  AgentSessionOpenInput,
  AgentSessionReceipt,
  AgentSessionSendInput,
  OpenedAgentSession,
  StartedAgentSession,
} from "#execution/agent-sessions/start.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { HookNotFoundError } from "@workflow/errors";
import { resumeSessionStartHook } from "#hosts/workflow/session-inbox/resume.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { readSessionActiveTurn } from "#execution/session-event-stream.js";
import type { AgentSessionCancelInput, AgentSessionStatusInput } from "#execution/run-host.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import {
  createWorkflowRuntime,
  dispatchWorkflowSessionCommand,
  resolveContinuation,
} from "#hosts/workflow/runtime/workflow-runtime.js";

const WORKFLOW_LOCAL_SESSIONS: LocalAgentSessions = {
  async start(prepared, { context }) {
    const childRuntime = createWorkflowRuntime(prepared.runtime);
    const started = await contextStorage.run(
      new ContextContainer({ localDevRequest: context.localDevRequest }),
      () => childRuntime.createSession(prepared.runInput),
    );
    return { address: prepared.address(started.sessionId), deliveryId: prepared.deliveryId };
  },
  async command(opened, command) {
    const { continuationToken, sessionId } = opened.address;
    const result = await dispatchWorkflowSessionCommand({ command, sessionId });
    if (result.status === "accepted" || result.status === "reset") return result;
    const current = (await resolveContinuation(continuationToken))?.sessionId;
    if (current === undefined || current === sessionId) return result;
    return await dispatchWorkflowSessionCommand({ command, sessionId: current });
  },
  async commandLate(sessionId, command) {
    try {
      await resumeHook(sessionInboxHookToken(sessionCommandHookToken(sessionId)), command);
    } catch (error) {
      if (!HookNotFoundError.is(error)) throw error;
      if ((await resumeSessionStartHook(sessionId, command)) === undefined) throw error;
    }
  },
  getTurnState: (sessionId) => readSessionActiveTurn(sessionId),
};

function messageDigest(input: AgentSessionMessage, extra?: Record<string, unknown>): string {
  const { callId, message, outputSchema, replyId, replyTo } = input;
  return createHash("sha256")
    .update(JSON.stringify({ callId, message, outputSchema, replyId, replyTo, ...extra }))
    .digest("base64url")
    .slice(0, 16);
}

const workflowAgentSessions = agentSessionsOver({
  deliveryId: (kind, sessionId, send) => {
    const base = `agent-session:${getWorkflowMetadata().workflowRunId}:${getStepMetadata().stepId}:${sessionId}:${kind}`;
    return send === undefined ? base : `${base}:${messageDigest(send)}`;
  },
  local: WORKFLOW_LOCAL_SESSIONS,
  remote: { callbackBaseUrl: () => resolveWorkflowCallbackBaseUrl(getWorkflowMetadata().url) },
});

export async function openAgentSessionStep(
  input: AgentSessionOpenInput,
): Promise<StartedAgentSession> {
  "use step";

  const { model, name, reasoning } = input;
  const openDigest = messageDigest(input, { model, name, reasoning });
  return await workflowAgentSessions.open({ ...input, key: `${input.key}:${openDigest}` });
}

export async function sendAgentSessionMessageStep(
  input: AgentSessionSendInput,
): Promise<AgentSessionReceipt> {
  "use step";

  return await workflowAgentSessions.send(input);
}

export async function createRemoteReplyTokenStep(): Promise<string> {
  "use step";

  return remoteReplyHookToken(crypto.randomUUID());
}

export async function getAgentSessionStatusStep(
  input: AgentSessionStatusInput,
): Promise<ActiveTurnSnapshot> {
  "use step";

  return await workflowAgentSessions.status!(input);
}

export async function cancelAgentSessionTurnStep(input: AgentSessionCancelInput): Promise<void> {
  "use step";

  await workflowAgentSessions.cancelTurn(input);
}

export async function endAgentSessionsStep(input: {
  readonly sessions: readonly OpenedAgentSession[];
}): Promise<void> {
  "use step";

  await workflowAgentSessions.end(input);
}

export async function stopLateAgentSessionStep(opened: OpenedAgentSession): Promise<void> {
  "use step";

  await workflowAgentSessions.stopLate(opened);
}
