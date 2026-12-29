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
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";

const WORKFLOW_LOCAL_SESSIONS: LocalAgentSessions = {
  async start(prepared, { context }) {
    let callbackBaseUrl: string | undefined;
    try {
      const { url } = getWorkflowMetadata();
      if (typeof url === "string") callbackBaseUrl = resolveWorkflowCallbackBaseUrl(url);
    } catch {}
    const childRuntime = createDualHostedRuntime({
      ...prepared.runtime,
      ...(callbackBaseUrl !== undefined && { callbackBaseUrl }),
      runInRequest: false,
    });
    try {
      const started = await contextStorage.run(
        new ContextContainer({ localDevRequest: context.localDevRequest }),
        () => childRuntime.createSession(prepared.runInput),
      );
      return { address: prepared.address(started.sessionId), deliveryId: prepared.deliveryId };
    } finally {
      await childRuntime.close().catch(() => undefined);
    }
  },
  async command(opened, command) {
    const { continuationToken, sessionId } = opened.address;
    const runtime = createDualHostedRuntime({
      ...(opened.context.bundle !== undefined && {
        compiledArtifactsSource: opened.context.bundle.source,
      }),
      runInRequest: false,
    });
    try {
      const result = await runtime.dispatchSession({ command, sessionId });
      if (result.status === "accepted" || result.status === "reset") return result;
      const current = (await runtime.resolveContinuation(continuationToken))?.sessionId;
      if (current === undefined || current === sessionId) return result;
      return await runtime.dispatchSession({ command, sessionId: current });
    } finally {
      await runtime.close().catch(() => undefined);
    }
  },
  async commandLate(sessionId, command) {
    const runtime = createDualHostedRuntime({ runInRequest: false });
    let result: Awaited<ReturnType<typeof runtime.dispatchSession>>;
    try {
      result = await runtime.dispatchSession({ command, sessionId });
    } finally {
      await runtime.close().catch(() => undefined);
    }
    if (result.status === "accepted" || result.status === "reset") return;
    try {
      await resumeHook(sessionInboxHookToken(sessionCommandHookToken(sessionId)), command);
    } catch (error) {
      if (!HookNotFoundError.is(error)) throw error;
      if ((await resumeSessionStartHook(sessionId, command)) === undefined) throw error;
    }
  },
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

export async function cancelAgentSessionTurnStep(input: OpenedAgentSession): Promise<void> {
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
