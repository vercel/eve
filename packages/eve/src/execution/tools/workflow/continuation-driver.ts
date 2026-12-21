import type { ToolResultPart } from "ai";

import { ContextContainer, type AlsContext } from "#context/container.js";
import type { WorkflowRunAddress, WorkflowRunsPort } from "#context/core-host.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TaskOutputObserverKey } from "#context/keys.js";
import { createLogger, logError } from "#context/logging.js";
import { hasStage, stepCatalog } from "#definitions/harness/stack.js";
import { captureAgentSessionContextFromContainer } from "#execution/agent-sessions/context.js";
import {
  programAgentCallWorkflowReference,
  type ProgramAgentCallInput,
} from "#execution/code-mode/agent-call-reference.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { callsEndTurn, settleTurn } from "#execution/step/after-model.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import {
  consumeContinuationWakes,
  findContinuation,
  peekContinuationWakes,
  replaceContinuation,
  settleContinuationCall,
  wakeTaskWaiterOrDeliverResult,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  hasQueuedTurnInput,
  parkSession,
  stepSourceOf,
  waitOf,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  renderModelOutputText,
  renderTaskReceipt,
  renderTaskResults,
  renderTaskSentReceipt,
  renderTooManyTasksError,
  renderUnknownTaskError,
} from "#execution/tasks/render.js";
import { entryPointOf, isAgentTool } from "#execution/tasks/tool-entry-point.js";
import {
  projectModelOutput,
  projectToolSettlement,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { toolModelOutputContext } from "#execution/tool-port/tool-model-output.js";
import {
  executeRunHookToken,
  generateTaskId,
  isAgentModelsWorkflowId,
  isValidAuthSnapshot,
  MAX_WORKING_TASKS,
  packJsonRecord,
  parseWorkflowToolWake,
  readWorkflowToolContinuations,
  readWorkflowToolState,
  splitTaskIdInput,
  TASK_CANCEL_REASON,
  taskRunHookToken,
  WORKFLOW_TOOL_CONTINUATION_KIND,
  type WorkflowToolDetachedState,
  type WorkflowToolExecuteRunningState,
  type WorkflowToolHeldCommand,
  type WorkflowToolStartingState,
  type WorkflowToolTaskCallRef,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import {
  workflowToolRunFailureMessage,
  workflowToolRunOutcomeToToolResult,
} from "#execution/tools/workflow/outcome.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import { isAuthorizationPendingModelOutput } from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { readHitlState } from "#harness/hitl/index.js";
import {
  endTask,
  refuseDispatchedCall,
  settleTask,
  startDispatchedCalls,
  startTask,
  type TaskCallOutcome,
} from "#harness/session-machine/host-transitions.js";
import { lateTaskSpend, taskSpend } from "#harness/session-machine/runs.js";
import {
  CANCELLED_CALL_RESULT,
  endContinuation,
  finishRun,
  saveContinuations,
} from "#harness/session-machine/transitions.js";
import type { HarnessSession, StepResult } from "#harness/types.js";
import {
  earliestWakeAt,
  holdingDetachedTaskIds,
  type ContinuationSummary,
  type DetachedTaskAuthSnapshot,
  type ToolContinuation,
} from "#kernel/continuation.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { TOO_MANY_TASKS_CODE, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import { toError } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { RuntimeToolResultActionResult } from "#shared/runtime-action-types.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { usageSince } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";
import { snapshotValue } from "#shared/value-delta.js";
import { defaultToolModelOutput, type ToolModelOutput } from "#tools/model-output.js";

const log = createLogger("execution.workflow-tool-driver");

function captureCallAuth(als: AlsContext | undefined): DetachedTaskAuthSnapshot {
  const current = structuredClone((als?.get(AuthKey) ?? null) as JsonValue);
  const initiator = structuredClone((als?.get(InitiatorAuthKey) ?? null) as JsonValue);
  const steeredBy = als?.get(SteeredByKey) as readonly JsonValue[] | undefined;
  return {
    current,
    initiator,
    ...(steeredBy && steeredBy.length > 0 && { steeredBy: structuredClone([...steeredBy]) }),
  };
}

function captureCallAgentContext(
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

function runRequestIds(session: Pick<HarnessSession, "state">, runId: string): string[] {
  return [...readHitlState(session.state).relays]
    .filter(([, route]) => route.runId === runId)
    .map(([id]) => id);
}

function batchOwnerOf(store: SessionStore, callId: string): string | undefined {
  return store.view().turn.batches.find((batch) => Object.hasOwn(batch.work, callId))?.owner;
}

function deltaUsage(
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

function programAgentExecuteInput(
  definition: HarnessToolDefinition,
  toolName: string,
  input: JsonObject,
): { readonly executeInput?: JsonValue; readonly workflowId: string } {
  const isModels = isAgentModelsWorkflowId(definition.workflowId);
  if (definition.execute === undefined && (isAgentTool(definition) || isModels)) {
    const { message, model, outputSchema, reasoning } = input;
    return {
      executeInput: {
        message: typeof message === "string" ? message : "",
        target: isModels ? "agent" : toolName,
        ...(typeof model === "string" && { model }),
        ...(typeof reasoning === "string" && {
          reasoning: reasoning as AgentReasoningDefinition,
        }),
        ...(isObject(outputSchema) && { outputSchema }),
      } satisfies ProgramAgentCallInput,
      workflowId: programAgentCallWorkflowReference.workflowId,
    };
  }
  return {
    executeInput: definition.executeInput?.(input),
    workflowId: definition.workflowId!,
  };
}

function detachedContinuationEntry(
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

async function projectExecuteOutput(
  runtime: StepRuntime,
  store: SessionStore,
  result: RuntimeToolResultActionResult,
  definition: HarnessToolDefinition | undefined,
  raw: boolean,
): Promise<ToolResultPart["output"]> {
  return await projectToolSettlement({
    callId: result.callId,
    ctx: runtime.ctx,
    definition,
    isError: result.isError === true,
    output: result.output,
    projectErrorOutput: true,
    raw,
    scope:
      runtime.config?.harness && runtime.hostPorts ? toolOutputScope(runtime, store) : undefined,
    toolName: result.toolName,
  });
}

async function projectTaskResultBody(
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

async function sendHeldCommands(
  port: WorkflowRunsPort | undefined,
  address: WorkflowRunAddress,
  commands: readonly WorkflowToolHeldCommand[] | undefined,
): Promise<void> {
  if (!port || !commands?.length) return;
  for (const command of commands) {
    if (command.kind === "call" && !isValidAuthSnapshot(command.auth)) continue;
    await port.send(address, packJsonRecord(command));
  }
}

async function handleForegroundWake(
  runtime: StepRuntime,
  store: SessionStore,
  message: Extract<WorkflowToolWakeMessage, { readonly kind: "outcome" }>,
  getCatalog: () => Promise<StepCatalog>,
): Promise<boolean> {
  const entry = findContinuation(store, message.from.callId, WORKFLOW_TOOL_CONTINUATION_KIND);
  const state = entry ? readWorkflowToolState(entry) : undefined;
  if (
    state === undefined ||
    (state.phase !== "running" && state.phase !== "interrupting") ||
    state.runId !== message.from.runId
  ) {
    return false;
  }
  const requestIds = runRequestIds(store.session(), message.from.runId);
  if (requestIds.length > 0) {
    await store.apply(finishRun(store.view(), { requestIds }));
  }
  const result = workflowToolRunOutcomeToToolResult(message);
  const batch = store.view().turn.batches.find((candidate) => state.callId in candidate.work);
  const inOwnedBatch = state.programCall === true || batch?.owner !== undefined;
  const remainingUnsettled =
    batch === undefined
      ? 1
      : Object.entries(batch.work).filter(
          ([id, item]) => id !== state.callId && item.phase.kind !== "settled",
        ).length;
  const catalog = await getCatalog();
  const output = await projectExecuteOutput(
    runtime,
    store,
    result,
    catalog.get(state.toolName),
    inOwnedBatch,
  );
  const shouldEndTurn =
    batch !== undefined &&
    batch.owner === undefined &&
    remainingUnsettled === 0 &&
    (batch.endsTurn === true ||
      callsEndTurn(
        [
          {
            failed: result.isError === true,
            output: result.output,
            toolCallId: state.callId,
            toolName: state.toolName,
          },
        ],
        endsTurnTools(catalog, runtime.endsTurn),
      ));
  await settleContinuationCall(
    runtime,
    store,
    state.callId,
    state.toolName,
    output,
    message.usage,
    result,
  );
  return shouldEndTurn;
}

async function handleDetachedWake(
  runtime: StepRuntime,
  store: SessionStore,
  message: WorkflowToolWakeMessage,
  getCatalog: () => Promise<StepCatalog>,
): Promise<void> {
  const { detached } = readWorkflowToolContinuations(store.session().state);
  const found =
    message.from.taskId !== undefined
      ? detached.find(({ state }) => state.taskId === message.from.taskId)
      : detached.find(({ state }) => state.runId === message.from.runId);
  if (found === undefined) return;
  const { continuation, state } = found;
  if (state.runId !== message.from.runId) return;
  const taskId = state.taskId;
  const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
  const port = runtime.hostPorts.host.workflowRuns;

  if (state.cancelled === true) {
    if (message.kind === "usage" || message.kind === "outcome") {
      const spend = deltaUsage(message.usage, state.usage);
      if (spend !== undefined) await store.apply(lateTaskSpend(store.view(), spend));
      if (message.kind === "outcome") {
        await store.apply(endContinuation(store.view(), continuation.callId, "cancelled"));
      } else if (message.usage !== undefined) {
        await replaceContinuation(
          store,
          detachedContinuationEntry(
            { ...state, usage: message.usage },
            continuation.task?.authSnapshot,
          ),
        );
      }
    } else if (message.kind === "started") {
      await port?.send(address, { kind: "end", reason: TASK_CANCEL_REASON });
    }
    return;
  }

  if (store.view().projection.view.tasks[taskId]?.status === "ended") return;

  if (message.kind === "started") {
    if (state.started) return;
    const held = state.heldCommands;
    const { heldCommands: _held, ...rest } = state;
    await replaceContinuation(
      store,
      detachedContinuationEntry({ ...rest, started: true }, continuation.task?.authSnapshot),
    );
    await sendHeldCommands(port, address, held);
    return;
  }

  if (message.kind === "usage") {
    const spend = deltaUsage(message.usage, state.usage);
    await replaceContinuation(
      store,
      detachedContinuationEntry(
        { ...state, usage: message.usage },
        continuation.task?.authSnapshot,
      ),
    );
    if (spend !== undefined) {
      await store.apply(
        taskSpend(store.view(), {
          settling: [],
          sourceCallId: message.from.callId,
          spend,
          taskId,
        }),
      );
    }
    return;
  }

  if (message.kind === "reply") {
    const spend = deltaUsage(message.usage, state.usage);
    const settlingSet = new Set(message.callIds);
    const matched = state.activeCalls.filter((call) => settlingSet.has(call.callId));
    const remaining = state.activeCalls.filter((call) => !settlingSet.has(call.callId));
    const outcome: Exclude<TaskCallOutcome, { readonly status: "cancelled" }> = {
      output: message.output,
      status: "completed",
    };
    const nextState: WorkflowToolDetachedState = {
      ...state,
      activeCalls: remaining,
      ...(message.usage !== undefined && { usage: message.usage }),
    };
    await replaceContinuation(
      store,
      detachedContinuationEntry(nextState, continuation.task?.authSnapshot),
    );
    const settled = settleTask(store.view(), { calls: matched, outcome });
    if (settled.events.length > 0) await store.apply(settled);
    if (spend !== undefined) {
      await store.apply(
        taskSpend(store.view(), {
          settling: settled.events,
          sourceCallId: message.from.callId,
          spend,
          taskId,
        }),
      );
    }
    if (matched.length > 0) {
      const body = await projectTaskResultBody(runtime, store, {
        calls: matched,
        definition: (await getCatalog()).get(state.toolName),
        outcome,
        taskId,
        toolName: state.toolName,
      });
      const block = renderTaskResults([
        { body, status: "completed", taskId, tool: state.toolName },
      ]);
      await wakeTaskWaiterOrDeliverResult(store, { block, id: taskId, status: "completed" });
    }
    return;
  }

  const spend = deltaUsage(message.usage, state.usage);
  const outcome: TaskCallOutcome =
    message.result.status === "completed"
      ? { output: message.result.output, status: "completed" }
      : message.result.status === "failed"
        ? { error: workflowToolRunFailureMessage(message), status: "failed" }
        : { status: "cancelled" };
  const remaining = state.activeCalls;
  const settled = settleTask(store.view(), { calls: remaining, outcome });
  if (settled.events.length > 0) await store.apply(settled);
  if (spend !== undefined) {
    await store.apply(
      taskSpend(store.view(), {
        settling: settled.events,
        sourceCallId: message.from.callId,
        spend,
        taskId,
      }),
    );
  }
  const requestIds = runRequestIds(store.session(), message.from.runId);
  await store.apply(finishRun(store.view(), { requestIds, taskId }));
  await store.apply(endTask(store.view(), { outcome, taskId }));
  await store.apply(
    endContinuation(
      store.view(),
      continuation.callId,
      outcome.status === "cancelled" ? "cancelled" : outcome.status,
    ),
  );
  if (remaining.length > 0 && outcome.status !== "cancelled") {
    const body = await projectTaskResultBody(runtime, store, {
      calls: remaining,
      definition: (await getCatalog()).get(state.toolName),
      outcome,
      taskId,
      toolName: state.toolName,
    });
    const block = renderTaskResults([
      { body, status: outcome.status, taskId, tool: state.toolName },
    ]);
    await wakeTaskWaiterOrDeliverResult(store, { block, id: taskId, status: outcome.status });
  } else if (remaining.length > 0) {
    await wakeTaskWaiterOrDeliverResult(store);
  }
}

async function settleRefusal(
  runtime: StepRuntime,
  store: SessionStore,
  entry: WorkflowToolStartingState,
  policy: "task-limit" | "task-unavailable",
  output: JsonObject,
): Promise<void> {
  const result = createRuntimeToolResultFromValue({
    callId: entry.callId,
    isError: true,
    output,
    toolName: entry.toolName,
  });
  await store.apply(refuseDispatchedCall(store.view(), { policy, result }));
  await settleContinuationCall(
    runtime,
    store,
    entry.callId,
    entry.toolName,
    { type: "error-json", value: output as JsonValue },
    undefined,
    result,
  );
}

async function launchStartingBatch(
  runtime: StepRuntime,
  store: SessionStore,
  getCatalog: () => Promise<StepCatalog>,
): Promise<void> {
  const { foreground } = readWorkflowToolContinuations(store.session().state);
  const starting = foreground.filter(
    (
      item,
    ): item is {
      readonly continuation: ToolContinuation;
      readonly state: WorkflowToolStartingState;
    } => item.state.phase === "starting",
  );
  if (starting.length === 0) return;

  const port = runtime.hostPorts.host.workflowRuns;
  if (port === undefined) {
    for (const { state } of starting) {
      const error = new Error(
        `Workflow tool "${state.toolName}" requires a host with workflowRuns support.`,
      );
      const result = createRuntimeToolResultFromValue({
        callId: state.callId,
        isError: true,
        output: error,
        toolName: state.toolName,
      });
      const output = await projectExecuteOutput(runtime, store, result, undefined, true);
      await settleContinuationCall(
        runtime,
        store,
        state.callId,
        state.toolName,
        output,
        undefined,
        result,
      );
    }
    return;
  }

  const sessionId = store.session().sessionId;
  const workingIds = [...holdingDetachedTaskIds(store.view().turn.detached)];
  const takenTaskIds = new Set<string>([
    ...Object.keys(store.view().projection.view.tasks),
    ...(store.view().turn.detached ?? []).map((entry) => entry.task?.taskId ?? entry.callId),
  ]);

  type LaunchOp =
    | {
        readonly auth: DetachedTaskAuthSnapshot;
        readonly entry: WorkflowToolStartingState;
        readonly executeInput?: JsonValue;
        readonly hookToken: string;
        readonly inOwnedBatch: boolean;
        readonly kind: "execute";
        readonly workflowId: string;
      }
    | {
        readonly auth: DetachedTaskAuthSnapshot;
        readonly entry: WorkflowToolStartingState;
        readonly entryPoint: "task" | "serve";
        readonly hookToken: string;
        readonly kind: "task";
        readonly taskId: string;
      }
    | {
        readonly address: WorkflowRunAddress;
        readonly command?: WorkflowToolHeldCommand;
        readonly entry: WorkflowToolStartingState;
        readonly kind: "receive";
        readonly taskId: string;
      };

  const ops: LaunchOp[] = [];

  for (const { state } of starting) {
    if (!isValidAuthSnapshot(state.auth)) {
      const error = new Error(
        `Workflow tool call "${state.callId}" is missing its captured authorization snapshot.`,
      );
      const result = createRuntimeToolResultFromValue({
        callId: state.callId,
        isError: true,
        output: error,
        toolName: state.toolName,
      });
      const output = await projectExecuteOutput(runtime, store, result, undefined, true);
      await settleContinuationCall(
        runtime,
        store,
        state.callId,
        state.toolName,
        output,
        undefined,
        result,
      );
      continue;
    }
    const callAuth = state.auth;
    const inOwnedBatch =
      state.programCall === true || batchOwnerOf(store, state.callId) !== undefined;
    if (state.entryPoint === "execute" || inOwnedBatch) {
      let workflowId = state.workflowId;
      let executeInput = state.executeInput;
      if (inOwnedBatch && state.programCall !== true) {
        const def = (await getCatalog()).get(state.toolName);
        if (def?.workflowId !== undefined) {
          ({ executeInput, workflowId } = programAgentExecuteInput(
            def,
            state.toolName,
            state.input,
          ));
        }
      }
      const hookToken = executeRunHookToken(sessionId, state.turnId, state.callId);
      if (store.view().projection.view.calls[state.callId]?.status !== "running") {
        await store.apply(
          startDispatchedCalls(store.view(), {
            executing: [{ callId: state.callId, clearedBy: state.clearedBy }],
            refused: [],
            started: [],
          }),
        );
      }
      ops.push({
        auth: callAuth,
        entry: state,
        executeInput,
        hookToken,
        inOwnedBatch,
        kind: "execute",
        workflowId,
      });
      continue;
    }

    if (state.entryPoint === "task" || state.entryPoint === "serve") {
      const existingTaskId = store.view().projection.view.calls[state.callId]?.taskId;
      if (existingTaskId === undefined && workingIds.length >= MAX_WORKING_TASKS) {
        await settleRefusal(runtime, store, state, "task-limit", {
          code: TOO_MANY_TASKS_CODE,
          message: renderTooManyTasksError(MAX_WORKING_TASKS, workingIds),
        });
        continue;
      }
      const taskId = existingTaskId ?? generateTaskId(state.toolName, takenTaskIds);
      takenTaskIds.add(taskId);
      if (!workingIds.includes(taskId)) workingIds.push(taskId);
      const hookToken = taskRunHookToken(sessionId, taskId);
      await store.apply(
        startTask(store.view(), {
          callId: state.callId,
          clearedBy: state.clearedBy,
          kind: state.isAgent ? "agent" : "tool",
          name: state.toolName,
          taskId,
          turnId: state.turnId,
        }),
      );
      ops.push({
        auth: callAuth,
        entry: state,
        entryPoint: state.entryPoint,
        hookToken,
        kind: "task",
        taskId,
      });
      continue;
    }

    const targetTaskId = state.targetTaskId ?? "";
    const existing = readWorkflowToolContinuations(store.session().state).detached.find(
      ({ state: d }) => d.taskId === targetTaskId,
    );
    const available =
      existing !== undefined &&
      existing.state.resumable &&
      existing.state.cancelled !== true &&
      existing.state.toolName === state.toolName &&
      store.view().projection.view.tasks[targetTaskId]?.status === "running";
    if (!available) {
      await settleRefusal(runtime, store, state, "task-unavailable", {
        code: UNKNOWN_TASK_CODE,
        message: renderUnknownTaskError(targetTaskId, state.toolName),
      });
      continue;
    }
    const wasIdle = existing.state.activeCalls.length === 0;
    if (wasIdle && workingIds.length >= MAX_WORKING_TASKS) {
      await settleRefusal(runtime, store, state, "task-limit", {
        code: TOO_MANY_TASKS_CODE,
        message: renderTooManyTasksError(MAX_WORKING_TASKS, workingIds),
      });
      continue;
    }
    if (wasIdle) workingIds.push(targetTaskId);
    await store.apply(
      startTask(store.view(), {
        callId: state.callId,
        clearedBy: state.clearedBy,
        kind: existing.state.taskKind,
        name: state.toolName,
        taskId: targetTaskId,
        turnId: state.turnId,
      }),
    );
    const agentContext = captureCallAgentContext(runtime.ctx, store, state);
    const command: WorkflowToolHeldCommand = {
      ...(agentContext !== undefined && { agentContext }),
      auth: callAuth,
      callId: state.callId,
      ...(state.executeInput !== undefined && { executeInput: state.executeInput }),
      input: state.input,
      kind: "call",
      sequence: state.sequence,
      stepIndex: state.stepIndex,
      turnId: state.turnId,
    };
    const updatedState: WorkflowToolDetachedState = {
      ...existing.state,
      activeCalls: [...existing.state.activeCalls, { callId: state.callId, turnId: state.turnId }],
      ...(!existing.state.started && {
        heldCommands: [...(existing.state.heldCommands ?? []), command],
      }),
    };
    await store.apply(
      saveContinuations(store.view(), [
        detachedContinuationEntry(
          updatedState,
          existing.continuation.task?.authSnapshot ?? callAuth,
        ),
      ]),
    );
    ops.push({
      address: { hookToken: existing.state.hookToken, runId: existing.state.runId },
      ...(existing.state.started && { command }),
      entry: state,
      kind: "receive",
      taskId: targetTaskId,
    });
  }

  if (ops.length === 0) return;

  await runtime.config.checkpoint?.(store.session());

  const outcomes = await Promise.all(
    ops.map(async (op) => {
      if (op.kind === "receive") {
        if (op.command !== undefined) {
          await port.send(op.address, packJsonRecord(op.command));
        }
        return { kind: "ok" as const, op };
      }
      try {
        const executeInput = op.kind === "execute" ? op.executeInput : op.entry.executeInput;
        const address = await port.start({
          auth: op.auth,
          callId: op.entry.callId,
          entry:
            op.kind === "execute"
              ? { entryPoint: "execute" }
              : { entryPoint: op.entryPoint, taskId: op.taskId },
          ...(executeInput !== undefined && { executeInput }),
          hookToken: op.hookToken,
          input: op.entry.input,
          sequence: op.entry.sequence,
          stepIndex: op.entry.stepIndex,
          toolName: op.entry.toolName,
          turnId: op.entry.turnId,
          workflowId: op.kind === "execute" ? op.workflowId : op.entry.workflowId,
        });
        return { address, kind: "started" as const, op };
      } catch (error) {
        return { error, kind: "failed" as const, op };
      }
    }),
  );

  for (const outcome of outcomes) {
    const { op } = outcome;
    if (outcome.kind === "ok" && op.kind === "receive") {
      const receipt = renderTaskSentReceipt(op.taskId);
      await settleContinuationCall(
        runtime,
        store,
        op.entry.callId,
        op.entry.toolName,
        { type: "text", value: receipt },
        undefined,
        createRuntimeToolResultFromValue({
          callId: op.entry.callId,
          output: receipt,
          toolName: op.entry.toolName,
        }),
      );
      continue;
    }
    if (outcome.kind === "started" && op.kind === "execute") {
      const startedAtMs = op.entry.startedAtMs ?? runtime.config.now?.() ?? Date.now();
      const runAuthSnapshot = op.entry.authSnapshot ?? authSnapshot;
      const canBackground = !op.inOwnedBatch && op.entry.canBackground !== false;
      const runningState: WorkflowToolExecuteRunningState = {
        ...(runAuthSnapshot !== undefined && { authSnapshot: runAuthSnapshot }),
        callId: op.entry.callId,
        hookToken: outcome.address.hookToken,
        ...(op.entry.isAgent && { isAgent: true }),
        phase: "running",
        ...(op.inOwnedBatch && { programCall: true as const }),
        runId: outcome.address.runId,
        sequence: op.entry.sequence,
        startedAtMs,
        stepIndex: op.entry.stepIndex,
        toolName: op.entry.toolName,
        turnId: op.entry.turnId,
      };
      await replaceContinuation(store, {
        callId: op.entry.callId,
        ...(canBackground && { canBackground: true }),
        kind: WORKFLOW_TOOL_CONTINUATION_KIND,
        onSteer: "cancel",
        startedAtMs,
        state: packJsonRecord(runningState),
        version: 1,
        waiting: { hookTokens: [outcome.address.hookToken] },
      });
      continue;
    }
    if (outcome.kind === "started" && op.kind === "task") {
      const detachedState: WorkflowToolDetachedState = {
        activeCalls: [{ callId: op.entry.callId, turnId: op.entry.turnId }],
        hookToken: outcome.address.hookToken,
        phase: "detached",
        resumable: op.entryPoint === "serve",
        runId: outcome.address.runId,
        started: false,
        taskId: op.taskId,
        taskKind: op.entry.isAgent ? "agent" : "tool",
        toolName: op.entry.toolName,
      };
      await store.apply(
        saveContinuations(store.view(), [detachedContinuationEntry(detachedState, op.auth)]),
      );
      const receipt = renderTaskReceipt({
        id: op.taskId,
        resumable: op.entryPoint === "serve",
        tool: op.entry.toolName,
      });
      await settleContinuationCall(
        runtime,
        store,
        op.entry.callId,
        op.entry.toolName,
        { type: "text", value: receipt },
        undefined,
        createRuntimeToolResultFromValue({
          callId: op.entry.callId,
          output: receipt,
          toolName: op.entry.toolName,
        }),
      );
      continue;
    }
    if (outcome.kind === "failed") {
      const err = toError(outcome.error);
      if (op.kind === "task") {
        logError(log, "task run failed to start", outcome.error, {
          taskId: op.taskId,
          toolName: op.entry.toolName,
        });
        const failOutcome: TaskCallOutcome = { error: err.message, status: "failed" };
        await store.apply(
          settleTask(store.view(), { calls: [{ callId: op.entry.callId }], outcome: failOutcome }),
        );
        await store.apply(endTask(store.view(), { outcome: failOutcome, taskId: op.taskId }));
      } else {
        logError(log, "workflow tool run failed to start", outcome.error, {
          callId: op.entry.callId,
          toolName: op.entry.toolName,
        });
      }
      const failedResult = createRuntimeToolResultFromValue({
        callId: op.entry.callId,
        isError: true,
        output: err,
        toolName: op.entry.toolName,
      });
      const raw = op.kind !== "execute" || op.inOwnedBatch;
      const output = await projectExecuteOutput(
        runtime,
        store,
        failedResult,
        raw ? undefined : (await getCatalog()).get(op.entry.toolName),
        raw,
      );
      await settleContinuationCall(
        runtime,
        store,
        op.entry.callId,
        op.entry.toolName,
        output,
        undefined,
        failedResult,
      );
    }
  }
  await runtime.config.checkpoint?.(store.session());
}

export const workflowToolContinuationDriver: ContinuationDriver = {
  kind: WORKFLOW_TOOL_CONTINUATION_KIND,

  start({ callId, clearedBy, ctx, definition, event, input, programCall, toolName }) {
    if (definition?.workflowId === undefined) return undefined;
    const raw = resolveToolCallInputObject(input, { callId, toolName });
    const auth = captureCallAuth(ctx);
    const isAgent = isAgentTool(definition) || isAgentModelsWorkflowId(definition.workflowId);
    const authSnapshot = authSnapshotOf(ctx);
    if (programCall === true) {
      const { executeInput, workflowId } = programAgentExecuteInput(definition, toolName, raw);
      const state: WorkflowToolStartingState = {
        auth,
        ...(authSnapshot !== undefined && { authSnapshot }),
        callId,
        ...(clearedBy !== undefined && { clearedBy }),
        entryPoint: "execute",
        ...(executeInput !== undefined && { executeInput }),
        input: raw,
        isAgent,
        phase: "starting",
        programCall: true,
        sequence: event.sequence,
        stepIndex: event.stepIndex,
        toolName,
        turnId: event.turnId,
        workflowId,
      };
      return {
        callId,
        kind: WORKFLOW_TOOL_CONTINUATION_KIND,
        onSteer: "cancel",
        state: packJsonRecord(state),
        version: 1,
      };
    }

    const rawEntry = entryPointOf(definition);
    let entryPoint: WorkflowToolStartingState["entryPoint"] = rawEntry;
    let callInput = raw;
    let targetTaskId: string | undefined;
    if (rawEntry === "serve") {
      const split = splitTaskIdInput(raw);
      callInput = split.input;
      if (split.taskId !== undefined) {
        entryPoint = "receive";
        targetTaskId = split.taskId;
      }
    }
    const executeInput = definition.executeInput?.(callInput);
    const reg = registrationOf(definition);
    const canBackground =
      entryPoint === "execute" && !(reg?.kind === "durable" && reg.canBackground === false);
    const state: WorkflowToolStartingState = {
      auth,
      ...(authSnapshot !== undefined && { authSnapshot }),
      callId,
      ...(canBackground && { canBackground: true }),
      ...(clearedBy !== undefined && { clearedBy }),
      entryPoint,
      ...(executeInput !== undefined && { executeInput }),
      input: callInput,
      isAgent,
      phase: "starting",
      sequence: event.sequence,
      stepIndex: event.stepIndex,
      ...(targetTaskId !== undefined && { targetTaskId }),
      toolName,
      turnId: event.turnId,
      workflowId: definition.workflowId,
    };
    return {
      callId,
      ...(canBackground && { canBackground: true }),
      kind: WORKFLOW_TOOL_CONTINUATION_KIND,
      onSteer: entryPoint === "execute" ? "cancel" : "keep",
      state: packJsonRecord(state),
      version: 1,
    };
  },

  inspect(runtime, store) {
    const wakes = peekContinuationWakes(runtime).flatMap((wake) => {
      const parsed = parseWorkflowToolWake(wake);
      return parsed === undefined ? [] : [parsed];
    });
    const { detached, foreground } = readWorkflowToolContinuations(store.session().state);
    const summaries: ContinuationSummary[] = [];

    for (const { continuation, state } of foreground) {
      const { state: _state, ...summary } = continuation;
      if (state.phase === "starting") {
        summaries.push(summary);
        continue;
      }
      const hasOutcome = wakes.some(
        (m) =>
          m.from.taskId === undefined &&
          m.kind === "outcome" &&
          m.from.callId === state.callId &&
          m.from.runId === state.runId,
      );
      if (hasOutcome) {
        const { waiting: _waiting, ...runnable } = summary;
        summaries.push({ ...runnable, onSteer: "keep" });
      } else {
        summaries.push(summary);
      }
    }

    for (const { continuation, state } of detached) {
      const { state: _state, ...summary } = continuation;
      const hasWake = wakes.some(
        (m) =>
          m.from.runId === state.runId &&
          (m.from.taskId === undefined || m.from.taskId === state.taskId),
      );
      if (hasWake) {
        const { waiting: _waiting, ...runnable } = summary;
        summaries.push(runnable);
      } else {
        summaries.push(summary);
      }
    }

    return summaries;
  },

  async resume(runtime, store): Promise<StepResult> {
    let cachedCatalog: Promise<StepCatalog> | undefined;
    const getCatalog = () => (cachedCatalog ??= stepCatalog(stepSourceOf(runtime, store)));

    const wakes = consumeContinuationWakes(
      runtime,
      (wake) => parseWorkflowToolWake(wake) !== undefined,
    ).flatMap((wake) => {
      const parsed = parseWorkflowToolWake(wake);
      return parsed === undefined ? [] : [parsed];
    });

    let endedTurn = false;
    for (const message of wakes) {
      if (message.from.taskId === undefined) {
        const handledForeground =
          message.kind === "outcome" &&
          (await handleForegroundWake(runtime, store, message, getCatalog));
        if (handledForeground) {
          endedTurn = true;
        } else {
          await handleDetachedWake(runtime, store, message, getCatalog);
        }
      } else {
        await handleDetachedWake(runtime, store, message, getCatalog);
      }
    }

    await launchStartingBatch(runtime, store, getCatalog);
    if (endedTurn && store.view().turn.batches.length === 0 && !hasQueuedTurnInput(store.view())) {
      return await settleTurn(runtime, store, { stepOutput: "" });
    }

    const activeTurnId = activeTurnIdOf(store.view().projection);
    if (activeTurnId === undefined) {
      return hasQueuedTurnInput(store.view())
        ? { outcome: { kind: "continue" }, session: store.session() }
        : { outcome: { kind: "idle" }, session: store.session() };
    }
    const hold = nextTaskHold.read(store.session().state);
    if (
      hold !== undefined &&
      hold.turnId === activeTurnId &&
      hold.woke !== true &&
      store.view().turn.batches.length === 0
    ) {
      const workingIds = workingTaskIdsOf(runtime, store);
      if (workingIds.length > 0) {
        const wakeAt = earliestWakeAt(store.view().turn.detached ?? []);
        return {
          outcome: {
            hold: { kind: "tasks", taskIds: workingIds },
            kind: "waiting",
            ...(wakeAt !== undefined && { wakeAt }),
          },
          session: store.session(),
        };
      }
    }
    const wait = waitOf(runtime, store);
    if (wait.kind === "waiting") return parkSession(runtime, store, wait.wakeAt);
    return { outcome: { kind: "continue" }, session: store.session() };
  },

  async detach(runtime, store, callId): Promise<void> {
    const fg = findContinuation(store, callId, WORKFLOW_TOOL_CONTINUATION_KIND);
    if (fg === undefined || fg.detached) return;
    const state = readWorkflowToolState(fg);
    if (state === undefined) return;
    if (state.phase === "starting") {
      await workflowToolContinuationDriver.cancel(runtime, store, callId);
      return;
    }
    if (state.phase !== "running") return;
    const takenTaskIds = new Set<string>([
      ...Object.keys(store.view().projection.view.tasks),
      ...(store.view().turn.detached ?? []).map((entry) => entry.task?.taskId ?? entry.callId),
    ]);
    const taskId = generateTaskId(state.toolName, takenTaskIds);
    const taskKind = state.isAgent ? ("agent" as const) : ("tool" as const);
    const detachedState: WorkflowToolDetachedState = {
      activeCalls: [{ callId: state.callId, turnId: state.turnId }],
      hookToken: state.hookToken,
      phase: "detached",
      resumable: false,
      runId: state.runId,
      started: true,
      taskId,
      taskKind,
      toolName: state.toolName,
    };
    const authSnapshot = state.authSnapshot ?? authSnapshotOf(runtime.ctx);
    const receipt = renderTaskReceipt({
      id: taskId,
      resumable: false,
      tool: state.toolName,
    });
    await store.apply(
      startTask(store.view(), {
        callId: state.callId,
        kind: taskKind,
        name: state.toolName,
        taskId,
        turnId: state.turnId,
      }),
    );
    await settleContinuationCall(
      runtime,
      store,
      state.callId,
      state.toolName,
      { type: "text", value: receipt },
      undefined,
      createRuntimeToolResultFromValue({
        callId: state.callId,
        output: receipt,
        toolName: state.toolName,
      }),
    );
    await store.apply(
      saveContinuations(store.view(), [detachedContinuationEntry(detachedState, authSnapshot)]),
    );
    await runtime.config.checkpoint?.(store.session());
  },

  async cancel(runtime, store, callId): Promise<void> {
    const port = runtime.hostPorts.host.workflowRuns;
    const fg = findContinuation(store, callId, WORKFLOW_TOOL_CONTINUATION_KIND);
    if (fg !== undefined && !fg.detached) {
      const state = readWorkflowToolState(fg);
      if (state === undefined) return;
      if (state.phase === "starting") {
        await settleContinuationCall(runtime, store, state.callId, state.toolName, {
          type: "error-text",
          value: CANCELLED_CALL_RESULT,
        });
        return;
      }
      if (state.phase === "running") {
        await port?.interrupt({ hookToken: state.hookToken, runId: state.runId });
        const interrupting: WorkflowToolExecuteRunningState = {
          ...state,
          phase: "interrupting",
        };
        await replaceContinuation(store, {
          callId: state.callId,
          kind: WORKFLOW_TOOL_CONTINUATION_KIND,
          onSteer: "keep",
          state: packJsonRecord(interrupting),
          version: 1,
          waiting: { hookTokens: [state.hookToken] },
        });
      }
      return;
    }

    const { detached } = readWorkflowToolContinuations(store.session().state);
    const found = detached.find(
      ({ continuation, state }) => continuation.callId === callId || state.taskId === callId,
    );
    if (found === undefined) return;
    const { continuation, state } = found;
    if (state.cancelled === true) return;
    const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
    const outcome: TaskCallOutcome = { reason: "task-cancel", status: "cancelled" };
    const isToolServe = state.resumable && state.taskKind !== "agent";

    if (isToolServe) {
      if (state.activeCalls.length === 0) return;
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
      const { heldCommands: _prevHeld, ...clean } = state;
      const nextState: WorkflowToolDetachedState = state.started
        ? { ...clean, activeCalls: [] }
        : {
            ...clean,
            activeCalls: [],
            heldCommands: [{ kind: "cancel", reason: TASK_CANCEL_REASON }],
          };
      await replaceContinuation(
        store,
        detachedContinuationEntry(nextState, continuation.task?.authSnapshot),
      );
      if (state.started) {
        await port?.stop(
          [{ address, ends: false }],
          { kind: "cancel", reason: TASK_CANCEL_REASON },
          { waitForEnd: false },
        );
      }
      return;
    }

    if (state.activeCalls.length > 0) {
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
    }
    const requestIds = runRequestIds(store.session(), state.runId);
    await store.apply(finishRun(store.view(), { requestIds, taskId: state.taskId }));
    await store.apply(endTask(store.view(), { outcome, taskId: state.taskId }));
    const { heldCommands: _held, ...clean } = state;
    await replaceContinuation(
      store,
      detachedContinuationEntry(
        { ...clean, activeCalls: [], cancelled: true },
        continuation.task?.authSnapshot,
      ),
    );
    const outright = await port?.stop(
      [{ address, ends: true }],
      { kind: "end", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    );
    if (Array.isArray(outright) && outright.includes(state.runId)) {
      await store.apply(endContinuation(store.view(), continuation.callId, "cancelled"));
    }
  },
};
