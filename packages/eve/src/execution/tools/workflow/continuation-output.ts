import type { ToolResultPart } from "ai";

import { relayEvent } from "#channel/relay-event.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import { ContextContainer, type AlsContext } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TaskOutputObserverKey } from "#context/keys.js";
import { hasStage } from "#definitions/harness/stack.js";
import { captureAgentSessionContextFromContainer } from "#execution/agent-sessions/context.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { renderModelOutputText } from "#execution/tasks/render.js";
import {
  projectModelOutput,
  projectToolSettlement,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { toolModelOutputContext } from "#execution/tool-port/tool-model-output.js";
import {
  packJsonRecord,
  WORKFLOW_TOOL_CONTINUATION_KIND,
  type WorkflowToolDetachedState,
  type WorkflowToolStartingState,
  type WorkflowToolTaskCallRef,
} from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolAskRequest,
  WorkflowToolRunRequestMessage,
} from "#execution/tools/workflow/messages.js";
import { isAuthorizationPendingModelOutput } from "#harness/authorization.js";
import { callOutcomeOf } from "#harness/call-outcome.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { readHitlState } from "#harness/hitl/index.js";
import type { TaskCallOutcome } from "#harness/session-machine/host-transitions.js";
import type { HarnessSession } from "#harness/types.js";
import type { DetachedTaskAuthSnapshot, ToolContinuation } from "#kernel/continuation.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { RuntimeToolResultActionResult } from "#shared/runtime-action-types.js";
import { usageSince } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { snapshotValue } from "#shared/value-delta.js";
import { defaultToolModelOutput, type ToolModelOutput } from "#tools/model-output.js";

export function captureCallAuth(als: AlsContext | undefined): DetachedTaskAuthSnapshot {
  const current = structuredClone((als?.get(AuthKey) ?? null) as JsonValue);
  const initiator = structuredClone((als?.get(InitiatorAuthKey) ?? null) as JsonValue);
  const steeredBy = als?.get(SteeredByKey) as readonly JsonValue[] | undefined;
  return {
    current,
    initiator,
    ...(steeredBy && steeredBy.length > 0 && { steeredBy: structuredClone([...steeredBy]) }),
  };
}

export function captureCallAgentContext(
  als: AlsContext | undefined,
  store: SessionStore,
  state: Pick<WorkflowToolStartingState, "callId" | "sequence" | "turnId">,
): JsonObject | undefined {
  if (
    !(als instanceof ContextContainer) ||
    als.get(SessionAgentKey) === undefined ||
    als.get(ChannelKey) === undefined
  ) {
    return undefined;
  }
  return packJsonRecord(
    captureAgentSessionContextFromContainer({
      callId: state.callId,
      ctx: als,
      sequence: state.sequence,
      session: store.session(),
      turnId: state.turnId,
    }),
  );
}

export function runRequestIds(session: Pick<HarnessSession, "state">, runId: string): string[] {
  return [...readHitlState(session.state).relays]
    .filter(([, route]) => route.runId === runId)
    .map(([id]) => id);
}

export function workflowAskPayload(
  message: WorkflowToolRunRequestMessage & { readonly request: WorkflowToolAskRequest },
): SubagentInteractionHookPayload {
  const { from, replyTo } = message;
  const authored = message.request.request;
  if (typeof authored.prompt !== "string" || authored.prompt.length === 0) {
    throw new TypeError("A workflow tool run request needs a non-empty `prompt`.");
  }
  const request: { -readonly [K in keyof InteractionRequest]: InteractionRequest[K] } = {
    kind: "question",
    prompt: authored.prompt,
  };
  if (authored.allowFreeform !== undefined) request.allowFreeform = authored.allowFreeform;
  if (authored.display !== undefined) request.display = authored.display;
  if (authored.title !== undefined) request.title = authored.title;
  if (authored.options !== undefined) request.options = [...authored.options];
  if (authored.initialOptionId !== undefined) request.initialOptionId = authored.initialOptionId;
  return {
    callId: from.callId,
    childSessionId: from.runId,
    events: [
      relayEvent("interaction.opened", {
        interactionId: replyTo,
        origin: {
          call: { callId: from.callId, input: from.input, name: from.toolName },
          interactionId: replyTo,
          sessionId: from.runId,
        },
        request,
        subject: { callId: from.callId },
      }),
    ],
    kind: "subagent-interaction",
    route: { childContinuationToken: replyTo },
    subagentName: from.toolName,
  };
}

export function batchOwnerOf(store: SessionStore, callId: string): string | undefined {
  return store.view().turn.batches.find((batch) => Object.hasOwn(batch.work, callId))?.owner;
}

export function deltaUsage(
  next: TokenUsage | undefined,
  previous: TokenUsage | undefined,
): TokenUsage | undefined {
  if (next === undefined) return undefined;
  const delta = usageSince(next, previous);
  const changed =
    delta.inputTokens !== 0 ||
    delta.outputTokens !== 0 ||
    delta.cacheReadTokens !== 0 ||
    delta.cacheWriteTokens !== 0 ||
    (delta.costUsd !== undefined && (delta.costUsd !== 0 || previous?.costUsd === undefined));
  return changed ? delta : undefined;
}

export function detachedContinuationEntry(
  state: WorkflowToolDetachedState,
  authSnapshot: DetachedTaskAuthSnapshot | undefined,
): ToolContinuation {
  const status = state.cancelled
    ? ("cancelled" as const)
    : state.activeCalls.length > 0
      ? ("working" as const)
      : ("idle" as const);
  return {
    callId: state.taskId,
    detached: true,
    kind: WORKFLOW_TOOL_CONTINUATION_KIND,
    onSteer: "keep",
    state: packJsonRecord(state),
    task: {
      ...(authSnapshot !== undefined && { authSnapshot }),
      holdsTurn: status === "working",
      ...(state.resumable &&
        !state.cancelled && { keepTaskOpen: true as const, resumable: true as const }),
      status,
      taskId: state.taskId,
      taskKind: state.taskKind,
      toolName: state.toolName,
      ...(status === "working" && { waitingOn: "hook" as const }),
    },
    version: 1,
    waiting: { hookTokens: [state.hookToken] },
  };
}

export async function projectExecuteOutput(
  runtime: StepRuntime,
  store: SessionStore,
  result: RuntimeToolResultActionResult,
  definition: HarnessToolDefinition | undefined,
  raw: boolean,
): Promise<ToolResultPart["output"]> {
  const error = result.isError === true ? callOutcomeOf(result).error : undefined;
  return await projectToolSettlement({
    callId: result.callId,
    ctx: runtime.ctx,
    definition,
    ...(error !== undefined && { error }),
    isError: result.isError === true,
    output: result.output,
    projectErrorOutput: true,
    raw,
    scope:
      runtime.config?.harness && runtime.hostPorts ? toolOutputScope(runtime, store) : undefined,
    toolName: result.toolName,
  });
}

export async function projectTaskResultBody(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly calls: readonly WorkflowToolTaskCallRef[];
    readonly definition: HarnessToolDefinition | undefined;
    readonly outcome: Exclude<TaskCallOutcome, { readonly status: "cancelled" }>;
    readonly taskId: string;
    readonly toolName: string;
  },
): Promise<string> {
  const { calls, definition, outcome, taskId, toolName } = input;
  const callId = calls[0]?.callId ?? taskId;
  const projectHarness =
    runtime.config?.harness && hasStage(runtime.config.harness, "toolResult")
      ? async (params: {
          readonly authoredProjection: boolean;
          readonly output: ToolModelOutput;
        }) =>
          (
            await projectModelOutput(
              {
                ctx: runtime.ctx,
                history: store.session().history,
                stack: runtime.config.harness,
                view: store.view().projection.view,
              },
              {
                authoredProjection: params.authoredProjection,
                callId,
                output: params.output,
                toolName,
                withStorage: false,
              },
            )
          ).output
      : undefined;

  if (outcome.status === "failed") {
    if (projectHarness === undefined) return outcome.error;
    const projected = await projectHarness({
      authoredProjection: false,
      output: { type: "error-text", value: outcome.error },
    });
    return renderModelOutputText(projected);
  }

  const value = outcome.output ?? null;
  const authoredProjection = definition?.toModelOutput !== undefined;
  if (!authoredProjection && projectHarness === undefined) {
    return renderModelOutputText(value);
  }
  let base: ToolModelOutput;
  if (authoredProjection) {
    const project = async () =>
      (await definition.toModelOutput!(
        snapshotValue(value),
        toolModelOutputContext(runtime.ctx, toolName, callId),
      )) as ToolModelOutput;
    const recover = () => defaultToolModelOutput(value);
    const observeOutput = runtime.ctx?.get(TaskOutputObserverKey);
    if (observeOutput !== undefined) {
      base = await observeOutput(toolName, calls, project, recover);
    } else {
      try {
        base = await project();
      } catch {
        base = recover();
      }
    }
  } else {
    base = defaultToolModelOutput(value);
  }
  if (projectHarness !== undefined && !isAuthorizationPendingModelOutput(value)) {
    base = await projectHarness({ authoredProjection, output: base });
  }
  return renderModelOutputText(base);
}
