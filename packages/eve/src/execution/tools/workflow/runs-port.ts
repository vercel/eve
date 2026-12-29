import { ContextContainer, type AlsContext } from "#context/container.js";
import type {
  WorkflowRunAddress,
  WorkflowRunsPort,
  WorkflowRunStartRequest,
} from "#context/core-host.js";
import { ParentSessionKey } from "#context/keys.js";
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

export type CaptureWorkflowAgentSessionContext = (input: {
  readonly callId: string;
  readonly ctx: AlsContext;
  readonly sequence: number;
  readonly session: HarnessSessionBase;
  readonly turnId: string;
}) => AgentSessionContext;

export function createSessionWorkflowRunsPort(input: {
  readonly captureContext?: CaptureWorkflowAgentSessionContext;
  readonly ctx: AlsContext;
  readonly onRunActivity?: (sessionId?: string) => void;
  readonly ownerOf?: (sessionId: string) => WorkflowToolRunOwner;
  readonly recordRemoteBinding?: (parentSessionId: string, binding: JsonObject) => Promise<void>;
  readonly session: () => HarnessSessionBase;
  readonly startRun: StartWorkflowToolRun;
}): WorkflowRunsPort {
  const { ctx, onRunActivity, startRun } = input;
  const ownerOf =
    input.ownerOf ??
    ((sessionId: string): WorkflowToolRunOwner => ({
      inbox: sessionInboxHookToken(sessionCommandHookToken(sessionId)),
    }));
  const captureContext: CaptureWorkflowAgentSessionContext =
    input.captureContext ??
    ((args) => {
      if (!(args.ctx instanceof ContextContainer)) {
        throw new Error(
          `Workflow start request "${args.callId}" requires a ContextContainer or custom captureContext.`,
        );
      }
      return captureAgentSessionContextFromContainer({
        ...args,
        ctx: args.ctx,
      });
    });

  return {
    async start(request: WorkflowRunStartRequest): Promise<WorkflowRunAddress> {
      const session = input.session();
      const auth = readSavedSessionAuth(request.auth);
      if (auth === undefined) {
        throw new Error(
          `Workflow start request "${request.callId}" is missing its captured authorization snapshot.`,
        );
      }
      const agentContext = captureContext({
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
      onRunActivity?.(session.sessionId);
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
        const sequence = typeof command.sequence === "number" ? command.sequence : 0;
        const stepIndex = typeof command.stepIndex === "number" ? command.stepIndex : 0;
        const turnId = typeof command.turnId === "string" ? command.turnId : "";
        const savedAgentContext = readSavedAgentContext(command.agentContext);
        if (savedAgentContext === undefined && input.captureContext === undefined) {
          throw new Error(
            `Workflow call command "${command.callId}" is missing its captured agent session context.`,
          );
        }
        const agentContext =
          savedAgentContext ??
          captureContext({
            callId: command.callId,
            ctx,
            sequence,
            session: input.session(),
            turnId,
          });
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
        if (wire.kind === "call") onRunActivity?.(input.session().sessionId);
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

    ...(input.recordRemoteBinding !== undefined && {
      recordRemoteBinding: input.recordRemoteBinding,
    }),
  };
}
