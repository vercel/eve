import type { ContextContainer } from "#context/container.js";
import type {
  WorkflowRunAddress,
  WorkflowRunsPort,
  WorkflowRunStartRequest,
} from "#context/core-host.js";
import { AuthKey, InitiatorAuthKey, ParentSessionKey, SteeredByKey } from "#context/keys.js";
import type { SessionAuth } from "#context/session-context.js";
import {
  captureAgentSessionContextFromContainer,
  type AgentSessionContext,
} from "#execution/agent-sessions/context.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { deliverWorkflowRunInterrupt, stopRuns } from "#execution/stop-runs.js";
import { isValidAuthSnapshot } from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolRunControlMessage,
  WorkflowToolRunOwner,
} from "#execution/tools/workflow/messages.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { isRunTargetGone } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

function sessionAuthOf(ctx: ContextContainer) {
  const steeredBy = ctx.get(SteeredByKey) ?? [];
  return {
    current: ctx.get(AuthKey) ?? null,
    initiator: ctx.get(InitiatorAuthKey) ?? null,
    ...(steeredBy.length > 0 && { steeredBy }),
  };
}

function readSavedSessionAuth(value: unknown): SessionAuth | undefined {
  if (!isValidAuthSnapshot(value)) return undefined;
  const raw: object = value;
  return raw as SessionAuth;
}

function readSavedAgentContext(value: unknown): AgentSessionContext | undefined {
  if (!isObject(value)) return undefined;
  const raw: object = value;
  return raw as AgentSessionContext;
}

function isGoneTarget(error: unknown): boolean {
  if (isRunTargetGone(error)) return true;
  const status =
    typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
  return status === 404 || status === 409 || status === 410;
}

export function createSessionWorkflowRunsPort(input: {
  readonly ctx: ContextContainer;
  readonly onRunActivity?: () => void;
  readonly session: () => HarnessSessionBase;
  readonly startRun: StartWorkflowToolRun;
}): WorkflowRunsPort {
  const { ctx, onRunActivity, startRun } = input;
  const ownerOf = (sessionId: string): WorkflowToolRunOwner => ({
    inbox: sessionInboxHookToken(sessionCommandHookToken(sessionId)),
  });

  return {
    async start(request: WorkflowRunStartRequest): Promise<WorkflowRunAddress> {
      const session = input.session();
      const auth = sessionAuthOf(ctx);
      const agentContext = captureAgentSessionContextFromContainer({
        callId: request.callId,
        ctx,
        sequence: request.sequence,
        session,
        turnId: request.turnId,
      });
      const address = await startRun({
        agentContext,
        callId: request.callId,
        entry: request.entry,
        ...(request.executeInput !== undefined && { executeInput: request.executeInput }),
        hookToken: request.hookToken,
        input: request.input,
        owner: ownerOf(session.sessionId),
        session: {
          auth,
          id: session.sessionId,
          parent: ctx.get(ParentSessionKey),
          turn: { id: request.turnId, sequence: request.sequence },
        },
        stepIndex: request.stepIndex,
        toolName: request.toolName,
        workflowId: request.workflowId,
      });
      onRunActivity?.();
      return address;
    },

    async send(address: WorkflowRunAddress, command: JsonObject): Promise<boolean> {
      let wire: WorkflowToolRunControlMessage;
      if (command.kind === "call" && typeof command.callId === "string") {
        const auth = readSavedSessionAuth(command.auth);
        if (auth === undefined) {
          throw new Error(
            `Workflow call command "${command.callId}" is missing its captured authorization snapshot.`,
          );
        }
        const agentContext = readSavedAgentContext(command.agentContext);
        if (agentContext === undefined) {
          throw new Error(
            `Workflow call command "${command.callId}" is missing its captured agent session context.`,
          );
        }
        const sequence = typeof command.sequence === "number" ? command.sequence : 0;
        const stepIndex = typeof command.stepIndex === "number" ? command.stepIndex : 0;
        const turnId = typeof command.turnId === "string" ? command.turnId : "";
        wire = {
          call: {
            agentContext,
            auth,
            callId: command.callId,
            ...(command.executeInput !== undefined && { executeInput: command.executeInput }),
            input: (command.input ?? {}) as JsonObject,
            sequence,
            stepIndex,
            turnId,
          },
          kind: "call",
        };
      } else if (command.kind === "cancel" && typeof command.reason === "string") {
        wire = { kind: "cancel", reason: command.reason };
      } else if (command.kind === "end" && typeof command.reason === "string") {
        wire = { kind: "end", reason: command.reason };
      } else if (command.kind === "interrupt") {
        wire = { kind: "interrupt" };
      } else {
        throw new Error(`Unsupported workflow run command "${String(command.kind)}".`);
      }
      try {
        await resumeRoutedHook(address.hookToken, wire);
        if (wire.kind === "call") onRunActivity?.();
        return true;
      } catch (error) {
        if (isGoneTarget(error)) return false;
        throw error;
      }
    },

    async interrupt(address: WorkflowRunAddress): Promise<void> {
      await deliverWorkflowRunInterrupt(address);
    },

    async stop(targets, stop, options) {
      return await stopRuns(
        targets.map((target) => ({ ends: target.ends, run: target.address })),
        stop,
        options,
      );
    },
  };
}
