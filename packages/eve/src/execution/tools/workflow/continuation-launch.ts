import type { WorkflowRunAddress, WorkflowRunsPort } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import { isSessionEndedError } from "#execution/agent-sessions/sessions-over.js";
import {
  programAgentCallWorkflowReference,
  type ProgramAgentCallInput,
} from "#execution/code-mode/agent-call-reference.js";
import {
  replaceContinuation,
  settleContinuationCall,
} from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  renderTaskReceipt,
  renderTaskSentReceipt,
  renderTooManyTasksError,
  renderUnknownTaskError,
} from "#execution/tasks/render.js";
import { isAgentTool } from "#execution/tasks/tool-entry-point.js";
import {
  batchOwnerOf,
  captureCallAgentContext,
  detachedContinuationEntry,
  projectExecuteOutput,
  runRequestIds,
} from "#execution/tools/workflow/continuation-output.js";
import {
  executeRunHookToken,
  generateTaskId,
  isAgentModelsWorkflowId,
  isValidAuthSnapshot,
  MAX_WORKING_TASKS,
  packJsonRecord,
  readWorkflowToolContinuations,
  taskRunHookToken,
  WORKFLOW_TOOL_CONTINUATION_KIND,
  type WorkflowToolDetachedState,
  type WorkflowToolExecuteRunningState,
  type WorkflowToolHeldCommand,
  type WorkflowToolStartingState,
} from "#execution/tools/workflow/continuation-state.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  endTask,
  refuseDispatchedCall,
  settleTask,
  startDispatchedCalls,
  startTask,
  type TaskCallOutcome,
} from "#harness/session-machine/host-transitions.js";
import {
  endContinuation,
  finishRun,
  saveContinuations,
} from "#harness/session-machine/transitions.js";
import {
  holdingDetachedTaskIds,
  type DetachedTaskAuthSnapshot,
  type ToolContinuation,
} from "#kernel/continuation.js";
import { TOO_MANY_TASKS_CODE, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import { toError } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";

const log = createLogger("execution.workflow-tool-driver");

export function programAgentExecuteInput(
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

export async function sendHeldCommands(
  port: WorkflowRunsPort | undefined,
  address: WorkflowRunAddress,
  commands: readonly WorkflowToolHeldCommand[] | undefined,
): Promise<{ readonly failedCallIds: readonly string[]; readonly runDead: boolean }> {
  if (!commands?.length) return { failedCallIds: [], runDead: false };
  const failedCallIds: string[] = [];
  let runDead = false;
  for (const command of commands) {
    if (command.kind === "call" && (!port || !isValidAuthSnapshot(command.auth))) {
      failedCallIds.push(command.callId);
      continue;
    }
    if (!port) continue;
    let sent = false;
    try {
      sent = await port.send(address, packJsonRecord(command));
      if (!sent) runDead = true;
    } catch (error) {
      sent = false;
      if (isSessionEndedError(error)) runDead = true;
    }
    if (!sent && command.kind === "call") {
      failedCallIds.push(command.callId);
    }
  }
  return { failedCallIds, runDead };
}

export async function settleRefusal(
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

export async function launchStartingBatch(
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
    const hasActiveCall = existing.state.activeCalls.some((c) => c.callId === state.callId);
    const hasHeldCommand = (existing.state.heldCommands ?? []).some(
      (c) => c.kind === "call" && c.callId === state.callId,
    );
    const updatedState: WorkflowToolDetachedState = {
      ...existing.state,
      activeCalls: hasActiveCall
        ? existing.state.activeCalls
        : [...existing.state.activeCalls, { callId: state.callId, turnId: state.turnId }],
      ...(!existing.state.started && {
        heldCommands: hasHeldCommand
          ? existing.state.heldCommands
          : [...(existing.state.heldCommands ?? []), command],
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
          try {
            const sent = await port.send(op.address, packJsonRecord(op.command));
            if (!sent) {
              return {
                dead: true as const,
                error: new Error(
                  `Task "${op.taskId}" is no longer running and could not receive the message.`,
                ),
                kind: "failed" as const,
                op,
              };
            }
          } catch (error) {
            return {
              dead: isSessionEndedError(error),
              error,
              kind: "failed" as const,
              op,
            };
          }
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
      const runAuthSnapshot = op.entry.authSnapshot ?? op.auth;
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
      } else if (op.kind === "receive") {
        logError(log, "workflow task follow-up failed to send", outcome.error, {
          callId: op.entry.callId,
          taskId: op.taskId,
          toolName: op.entry.toolName,
        });
        const target = readWorkflowToolContinuations(store.session().state).detached.find(
          ({ state }) => state.taskId === op.taskId,
        );
        if ("dead" in outcome && outcome.dead) {
          await settleRefusal(runtime, store, op.entry, "task-unavailable", {
            code: UNKNOWN_TASK_CODE,
            message: renderUnknownTaskError(op.taskId, op.entry.toolName),
          });
          if (target !== undefined) {
            const otherCalls = target.state.activeCalls.filter(
              (call) => call.callId !== op.entry.callId,
            );
            if (otherCalls.length > 0) {
              const remainingHeld = target.state.heldCommands?.filter(
                (cmd) => cmd.kind !== "call" || cmd.callId !== op.entry.callId,
              );
              const { heldCommands: _prevHeld, ...restState } = target.state;
              const nextState: WorkflowToolDetachedState = {
                ...restState,
                activeCalls: otherCalls,
                ...(remainingHeld?.length && { heldCommands: remainingHeld }),
              };
              await store.apply(
                saveContinuations(store.view(), [
                  detachedContinuationEntry(nextState, target.continuation.task?.authSnapshot),
                ]),
              );
            } else {
              const requestIds = runRequestIds(store.session(), target.state.runId);
              await store.apply(finishRun(store.view(), { requestIds, taskId: op.taskId }));
              await store.apply(
                endTask(store.view(), {
                  outcome: { output: "", status: "completed" },
                  taskId: op.taskId,
                }),
              );
              await store.apply(
                endContinuation(store.view(), target.continuation.callId, "completed"),
              );
            }
          }
          continue;
        }
        const failOutcome: TaskCallOutcome = { error: err.message, status: "failed" };
        await store.apply(
          settleTask(store.view(), { calls: [{ callId: op.entry.callId }], outcome: failOutcome }),
        );
        if (target !== undefined) {
          const remainingCalls = target.state.activeCalls.filter(
            (call) => call.callId !== op.entry.callId,
          );
          const remainingHeld = target.state.heldCommands?.filter(
            (cmd) => cmd.kind !== "call" || cmd.callId !== op.entry.callId,
          );
          const { heldCommands: _prevHeld, ...restState } = target.state;
          const nextState: WorkflowToolDetachedState = {
            ...restState,
            activeCalls: remainingCalls,
            ...(remainingHeld?.length && { heldCommands: remainingHeld }),
          };
          await store.apply(
            saveContinuations(store.view(), [
              detachedContinuationEntry(nextState, target.continuation.task?.authSnapshot),
            ]),
          );
        }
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
