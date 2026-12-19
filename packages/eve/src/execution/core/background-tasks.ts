import {
  AGENT_MODELS_SERVE_WORKFLOW_NAME,
  programAgentCallWorkflowReference,
  type ProgramAgentCallInput,
} from "#execution/code-mode/agent-call-reference.js";
import {
  renderFinalOutputWhileWorkingError,
  renderModelOutputText,
  renderTaskResults,
  type TaskResultBlock,
} from "#execution/tasks/render.js";
import {
  clearTaskResults,
  createTask,
  idleTasks,
  readTaskTable,
  takeTaskResults,
  taskRequestKinds,
  tasksWithResults,
  workingTaskIds,
  workingTasks,
  writeTaskTable,
  type CoreTaskRecord,
  type TaskResult,
} from "#execution/tasks/table-core.js";
import { entryPointOf, isAgentTool, isTaskTool } from "#execution/tasks/tool-entry-point.js";
import {
  resolveToolCallInputObject,
  type CoordinationToolCall,
} from "#execution/tool-port/coordination.js";
import { isAuthorizationPendingModelOutput } from "#harness/authorization.js";
import { requireClearance, type Clearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import {
  findBlockingWorkflowToolRun,
  removeBlockingWorkflowToolRuns,
} from "#execution/core/workflow-tool-runs.js";
import { readHitlState } from "#harness/hitl/index.js";
import { storedProjection, type RuntimeWait } from "#harness/session-machine/view.js";
import type {
  BackgroundTaskOutputProjector,
  BackgroundTasksPort,
  HarnessSession,
  HarnessToolLookup,
  SessionStateMap,
} from "#harness/types.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import type { HarnessTaskEntry, HarnessTasksSnapshot } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type {
  RuntimeActionResult,
  RuntimeWorkflowTaskRequest,
  WorkflowToolCallEntry,
} from "#shared/runtime-action-types.js";
import { sha256Hex } from "#shared/sha256.js";
import { snapshotValue } from "#shared/value-delta.js";
import {
  defaultToolModelOutput,
  type ToolModelOutput,
  type ToolModelOutputContext,
} from "#tools/model-output.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

export {
  clearTaskResults,
  createTask,
  readTaskTable,
  renderFinalOutputWhileWorkingError,
  workingTaskIds,
  writeTaskTable,
};

export function forgetFinishedRuns(
  session: HarnessSession,
  results: readonly RuntimeActionResult[],
  turnId: string,
): { readonly requestIds: readonly string[]; readonly session: HarnessSession } {
  let next = session;
  const requestIds: string[] = [];
  for (const result of results) {
    if (result.kind !== "tool-result") continue;
    const record = findBlockingWorkflowToolRun(next.state, result.callId, turnId);
    if (record === undefined) continue;
    for (const [requestId, route] of readHitlState(next.state).relays) {
      if (route.runId === record.address.runId) requestIds.push(requestId);
    }
    next = removeBlockingWorkflowToolRuns(next, turnId, record.callId);
  }
  return { requestIds, session: next };
}

export function snapshotTasks(
  session: { readonly state?: SessionStateMap },
  view?: SessionView,
  options?: { readonly finalReplyOnly?: boolean },
): HarnessTasksSnapshot {
  const current = readTaskTable(session.state);
  const resolvedView = view ?? storedProjection(session.state).view;
  const kinds = taskRequestKinds(resolvedView, current);
  const working: HarnessTaskEntry[] = workingTasks(current).map((r) => {
    const waitingOn = kinds.get(r.id);
    const hasWaitingOn = waitingOn !== undefined && waitingOn.length > 0;
    return {
      id: r.id,
      status: hasWaitingOn ? "waiting_on_person" : "working",
      tool: r.name,
      ...(hasWaitingOn && { waitingOn }),
    };
  });
  const idle: HarnessTaskEntry[] = idleTasks(current).map((r) => ({
    id: r.id,
    status: "idle",
    tool: r.name,
  }));
  const pendingResults = tasksWithResults(current).reduce((sum, r) => sum + r.results.length, 0);
  return {
    ...(options?.finalReplyOnly !== undefined && { finalReplyOnly: options.finalReplyOnly }),
    idle,
    pendingResults,
    working,
  };
}

export const defaultBackgroundTasksPort: BackgroundTasksPort = {
  appendContext: appendTaskContext,
  clearResults: clearTaskResults,
  dispatch: dispatchCalls,
  forgetFinishedRuns,
  snapshot: snapshotTasks,
  workingError: renderFinalOutputWhileWorkingError,
  workingTaskIds: (session) => workingTaskIds(session as HarnessSession),
};

const ABSENT_TASK_IDS: ReadonlySet<string> = new Set(["", "undefined", "null"]);

export interface ServeCallInput {
  readonly input: JsonObject;
  readonly taskId?: string;
}

export interface WorkflowCall {
  readonly callId: string;
  readonly definition?: HarnessToolDefinition;
  readonly input: JsonObject;
  readonly toolName: string;
  readonly turnId: string;
}

export interface CommittedCallEntry {
  readonly entry: WorkflowToolCallEntry;
  readonly input: JsonObject;
  readonly session: HarnessSession;
}

export interface BackgroundDispatch {
  readonly calls: readonly CoordinationToolCall[];
  readonly clearances: Readonly<Record<string, Clearance>>;
  readonly owner?: string;
  readonly promoted?: readonly PromotedTaskCall[];
  readonly tools: HarnessToolLookup;
  readonly turnId: string;
}

export interface BackgroundDispatchResult {
  readonly requests: RuntimeWait["tasks"];
  readonly session: HarnessSession;
}

export type ToolModelOutputContextFactory = (
  toolName: string,
  callId: string,
) => ToolModelOutputContext;

export type TaskOutputObserver = <T>(
  tool: string,
  calls: readonly { readonly callId: string; readonly turnId?: string }[],
  project: () => T | Promise<T>,
  recover?: (error: unknown) => T,
) => Promise<T>;

export async function appendTaskContext(input: {
  readonly messages: readonly HarnessModelMessage[];
  readonly observeOutput?: TaskOutputObserver;
  readonly outputContext: ToolModelOutputContextFactory;
  readonly projectOutput?: BackgroundTaskOutputProjector;
  readonly session: HarnessSession;
  readonly tools: HarnessToolLookup | (() => Promise<HarnessToolLookup>);
}): Promise<{
  readonly messages: readonly HarnessModelMessage[];
  readonly session: HarnessSession;
}> {
  const appended: HarnessModelMessage[] = [];
  let session = input.session;
  const { table, taken } = takeTaskResults(readTaskTable(session.state));
  if (taken.length > 0) {
    const tools = typeof input.tools === "function" ? await input.tools() : input.tools;
    const blocks: TaskResultBlock[] = [];
    for (const record of taken) {
      const def = tools.get(record.name);
      for (const result of record.results) {
        if (result.status === "failed") {
          let body = result.error;
          if (input.projectOutput !== undefined) {
            const projected = await input.projectOutput({
              authoredProjection: false,
              callId: result.calls?.[0]?.callId ?? record.id,
              output: { type: "error-text", value: result.error },
              toolName: record.name,
            });
            if (projected.type === "error-text" || projected.type === "text") {
              body = projected.value;
            }
          }
          blocks.push({
            body,
            status: "failed",
            taskId: record.id,
            tool: record.name,
          });
        } else {
          blocks.push({
            body: await projectOutput(
              record,
              result,
              def,
              input.outputContext,
              input.observeOutput,
              input.projectOutput,
            ),
            status: "completed",
            taskId: record.id,
            tool: record.name,
          });
        }
      }
    }
    session = writeTaskTable(session, table);
    appended.push(createFrameworkUserMessage("task.result", renderTaskResults(blocks)));
  }
  return { messages: appended, session };
}

export function splitTaskIdInput(modelInput: JsonObject): ServeCallInput {
  const { [TASK_ID_INPUT]: taskId, ...input } = modelInput;
  return typeof taskId === "string" && !ABSENT_TASK_IDS.has(taskId) ? { input, taskId } : { input };
}

export function commitCallEntry(session: HarnessSession, call: WorkflowCall): CommittedCallEntry {
  const entryPoint = entryPointOf(call.definition);
  if (entryPoint === "execute") return { entry: { entryPoint }, input: call.input, session };
  if (entryPoint === "task") return commitTask(session, call, entryPoint, call.input);
  const { input, taskId } = splitTaskIdInput(call.input);
  return taskId === undefined
    ? commitTask(session, call, entryPoint, input)
    : { entry: { entryPoint: "receive", taskId }, input, session };
}

export function commitTask(
  session: HarnessSession,
  call: Pick<WorkflowCall, "callId" | "definition" | "toolName" | "turnId">,
  entryPoint: "task" | "serve",
  input: JsonObject,
): CommittedCallEntry {
  const created = createTask(readTaskTable(session.state), {
    callId: call.callId,
    kind: isAgentTool(call.definition) ? "agent" : "tool",
    name: call.toolName,
    resumable: entryPoint === "serve",
    turnId: call.turnId,
  });
  return {
    entry: { entryPoint, taskId: created.taskId },
    input,
    session: writeTaskTable(session, created.table),
  };
}

export function admitWorkflowTask(
  task: RuntimeWorkflowTaskRequest,
  clearance: Clearance,
): RuntimeWorkflowTaskRequest {
  requireClearance(clearance, task.callId);
  const allowed = { ...task, clearedBy: clearance.clearedBy };
  return { ...allowed, admission: { callId: clearance.callId, fingerprint: fingerprint(allowed) } };
}

export const hasWorkflowAdmission = (task: RuntimeWorkflowTaskRequest): boolean =>
  task.admission?.callId === task.callId && task.admission.fingerprint === fingerprint(task);

export interface ProgramWorkflowCall {
  readonly callId: string;
  readonly clearance: Clearance;
  readonly input: JsonObject;
  readonly toolName: string;
}

export function isAgentModelsWorkflowId(workflowId: string | undefined): boolean {
  return workflowId !== undefined && workflowId.endsWith(`//${AGENT_MODELS_SERVE_WORKFLOW_NAME}`);
}

export function collectProgramWorkflowCalls(
  calls: readonly ProgramWorkflowCall[],
  tools: HarnessToolLookup,
): readonly RuntimeWorkflowTaskRequest[] {
  return calls.map(({ callId, clearance, input, toolName }) => {
    requireClearance(clearance, callId);
    const definition = tools.get(toolName);
    if (definition?.workflowId === undefined) {
      throw new Error(`Workflow tool "${toolName}" has no workflow.`);
    }
    const isModels = isAgentModelsWorkflowId(definition.workflowId);
    const { message, model, outputSchema, reasoning } = input;
    const request =
      definition.execute === undefined && (isAgentTool(definition) || isModels)
        ? {
            executeInput: {
              message: typeof message === "string" ? message : "",
              target: isModels ? "agent" : toolName,
              ...(typeof model === "string" && { model }),
              ...(typeof reasoning === "string" && {
                reasoning: reasoning as AgentReasoningDefinition,
              }),
              ...(isObject(outputSchema) && { outputSchema: outputSchema as JsonObject }),
            } satisfies ProgramAgentCallInput,
            workflowId: programAgentCallWorkflowReference.workflowId,
          }
        : {
            executeInput: definition.executeInput?.(input),
            workflowId: definition.workflowId,
          };
    return admitWorkflowTask(
      {
        ...request,
        callId,
        entry: { entryPoint: "execute" },
        input,
        kind: "workflow-task",
        toolName,
      },
      clearance,
    );
  });
}

export function dispatchCalls(
  session: HarnessSession,
  dispatch: BackgroundDispatch,
): BackgroundDispatchResult {
  if (dispatch.owner !== undefined) {
    return {
      requests: collectProgramWorkflowCalls(
        dispatch.calls.map(({ input, toolCallId: callId, toolName }) => ({
          callId,
          clearance: clearanceOf(dispatch.clearances, callId),
          input: resolveToolCallInputObject(input, { callId, toolName }),
          toolName,
        })),
        dispatch.tools,
      ),
      session,
    };
  }
  const dispatched = collectWorkflowCalls({
    clearances: dispatch.clearances,
    session,
    toolCalls: dispatch.calls,
    tools: dispatch.tools,
    turnId: dispatch.turnId,
  });
  let nextSession = dispatched.session;
  const requests: RuntimeWorkflowTaskRequest[] = [...dispatched.workflowRequests];
  for (const promoted of dispatch.promoted ?? []) {
    requireClearance(promoted.clearance, promoted.callId);
    const resolvedInput = resolveToolCallInputObject(promoted.input, {
      callId: promoted.callId,
      toolName: promoted.toolName,
    });
    const committed = commitTask(
      nextSession,
      { callId: promoted.callId, toolName: promoted.toolName, turnId: dispatch.turnId },
      "task",
      resolvedInput,
    );
    nextSession = committed.session;
    requests.push(
      admitWorkflowTask(
        {
          callId: promoted.callId,
          entry: committed.entry,
          executeInput: promoted.handoff,
          input: committed.input,
          kind: "workflow-task",
          ...(promoted.preview !== undefined && { preview: promoted.preview }),
          toolName: promoted.toolName,
          workflowId: promoted.workflowId,
        },
        promoted.clearance,
      ),
    );
  }
  return { requests, session: nextSession };
}

export function collectWorkflowCalls(input: {
  readonly clearances: Readonly<Record<string, Clearance>>;
  readonly session: HarnessSession;
  readonly toolCalls: readonly CoordinationToolCall[];
  readonly tools: HarnessToolLookup;
  readonly turnId: string;
}): {
  readonly session: HarnessSession;
  readonly workflowRequests: readonly RuntimeWorkflowTaskRequest[];
} {
  let { session } = input;
  const workflowRequests: RuntimeWorkflowTaskRequest[] = [];
  for (const toolCall of input.toolCalls) {
    const definition = input.tools.get(toolCall.toolName);
    if (isTaskTool(definition)) continue;
    const clearance = clearanceOf(input.clearances, toolCall.toolCallId);
    requireClearance(clearance, toolCall.toolCallId);
    const committed = commitCallEntry(session, {
      callId: toolCall.toolCallId,
      definition,
      input: resolveToolCallInputObject(toolCall.input, {
        callId: toolCall.toolCallId,
        toolName: toolCall.toolName,
      }),
      toolName: toolCall.toolName,
      turnId: input.turnId,
    });
    session = committed.session;
    workflowRequests.push(
      admitWorkflowTask(
        createCoordinationRequestFromToolCall({
          entry: committed.entry,
          input: committed.input,
          toolCall,
          tools: input.tools,
        }),
        clearance,
      ),
    );
  }
  return { session, workflowRequests };
}

export function createCoordinationRequestFromToolCall(input: {
  readonly entry: WorkflowToolCallEntry;
  readonly input: JsonObject;
  readonly toolCall: CoordinationToolCall;
  readonly tools: HarnessToolLookup;
}): RuntimeWorkflowTaskRequest {
  const def = input.tools.get(input.toolCall.toolName);
  if (def?.workflowId === undefined) {
    throw new Error(`Workflow tool "${input.toolCall.toolName}" has no workflow.`);
  }
  return {
    callId: input.toolCall.toolCallId,
    entry: input.entry,
    executeInput: def.executeInput?.(input.input),
    input: input.input,
    kind: "workflow-task",
    toolName: input.toolCall.toolName,
    workflowId: def.workflowId,
  };
}

function clearanceOf(clearances: Readonly<Record<string, Clearance>>, callId: string): Clearance {
  const clearance = clearances[callId];
  if (clearance === undefined) throw new Error(`Call "${callId}" has no clearance to dispatch.`);
  return clearance;
}

function fingerprint(task: RuntimeWorkflowTaskRequest): string {
  return sha256Hex(
    JSON.stringify(
      [
        task.callId,
        task.toolName,
        task.workflowId,
        task.entry,
        task.input,
        task.executeInput,
        task.clearedBy,
      ],
      (_k, field: unknown) =>
        field === null || typeof field !== "object" || Array.isArray(field)
          ? field
          : Object.fromEntries(
              Object.keys(field)
                .sort()
                .map((k) => [k, (field as Record<string, unknown>)[k]]),
            ),
    ),
  );
}

async function projectOutput(
  { id: taskId, name: tool }: CoreTaskRecord,
  result: Extract<TaskResult, { status: "completed" }>,
  definition: HarnessToolDefinition | undefined,
  outputContext: ToolModelOutputContextFactory,
  observeOutput: TaskOutputObserver | undefined,
  projectHarnessOutput?: BackgroundTaskOutputProjector,
): Promise<string> {
  const authoredProjection = definition?.toModelOutput !== undefined;
  if (!authoredProjection && projectHarnessOutput === undefined) {
    return renderModelOutputText(result.output);
  }
  const callId = result.calls?.[0]?.callId ?? taskId;
  let base: ToolModelOutput;
  if (authoredProjection) {
    const project = async () =>
      (await definition.toModelOutput!(
        snapshotValue(result.output),
        outputContext(tool, callId),
      )) as ToolModelOutput;
    const recover = () => defaultToolModelOutput(result.output);
    if (observeOutput !== undefined) {
      base = await observeOutput(tool, result.calls ?? [], project, recover);
    } else {
      try {
        base = await project();
      } catch {
        base = recover();
      }
    }
  } else {
    base = defaultToolModelOutput(result.output);
  }
  if (projectHarnessOutput !== undefined && !isAuthorizationPendingModelOutput(result.output)) {
    base = await projectHarnessOutput({
      authoredProjection,
      callId,
      output: base,
      toolName: tool,
    });
  }
  return renderModelOutputText(base);
}
