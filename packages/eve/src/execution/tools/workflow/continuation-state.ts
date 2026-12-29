import type { DeliverHookPayload } from "#channel/types.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import { pendingSessionEnd } from "#definitions/continuation.js";
import { AGENT_MODELS_SERVE_WORKFLOW_NAME } from "#execution/code-mode/agent-call-reference.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import {
  detachedContinuations,
  foregroundContinuations,
  storedProjection,
} from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
import { isSteeringDelivery, type SteeringTurn } from "#kernel/admission.js";
import {
  holdingDetachedTaskIds,
  type ContinuationWakePayload,
  type DetachedTaskAuthSnapshot,
  type ToolContinuation,
} from "#kernel/continuation.js";
import type { ClearedBy } from "#protocol/session-events/families/call-types.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import {
  unansweredTaskRequests,
  unsettledResponseInteractionIds,
} from "#protocol/session-projection/task-requests.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const WORKFLOW_TOOL_CONTINUATION_KIND = "workflow-tool";
export const MAX_WORKING_TASKS = 32;
export const TASK_CANCEL_REASON = "The task was cancelled.";
export const TURN_CANCEL_REASON = "The turn that called the tool was cancelled.";

const TASK_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const ABSENT_TASK_IDS: ReadonlySet<string> = new Set(["", "undefined", "null"]);

export type WorkflowToolWakeMessage = Extract<
  WorkflowToolRunMessage,
  { readonly kind: "started" | "reply" | "usage" | "outcome" }
>;

export interface WorkflowToolTaskCallRef {
  readonly callId: string;
  readonly turnId: string;
}

export type WorkflowToolHeldCommand =
  | {
      readonly agentContext?: JsonObject;
      readonly auth: DetachedTaskAuthSnapshot;
      readonly callId: string;
      readonly executeInput?: JsonValue;
      readonly input: JsonObject;
      readonly kind: "call";
      readonly sequence: number;
      readonly stepIndex: number;
      readonly turnId: string;
    }
  | {
      readonly kind: "cancel";
      readonly reason: string;
    };

export function isValidAuthSnapshot(value: unknown): value is DetachedTaskAuthSnapshot {
  if (!isObject(value)) return false;
  if (value.current !== null && !isObject(value.current)) return false;
  if (value.initiator !== null && !isObject(value.initiator)) return false;
  if (
    value.steeredBy !== undefined &&
    (!Array.isArray(value.steeredBy) || !value.steeredBy.every(isObject))
  ) {
    return false;
  }
  return true;
}

export interface WorkflowToolStartingState {
  readonly authSnapshot?: DetachedTaskAuthSnapshot;
  readonly phase: "starting";
  readonly auth?: DetachedTaskAuthSnapshot;
  readonly callId: string;
  readonly canBackground?: boolean;
  readonly clearedBy?: ClearedBy;
  readonly entryPoint: "execute" | "task" | "serve" | "receive";
  readonly executeInput?: JsonValue;
  readonly input: JsonObject;
  readonly isAgent: boolean;
  readonly programCall?: true;
  readonly sequence: number;
  readonly startedAtMs?: number;
  readonly stepIndex: number;
  readonly targetTaskId?: string;
  readonly toolName: string;
  readonly turnId: string;
  readonly workflowId: string;
}

export interface WorkflowToolExecuteRunningState {
  readonly authSnapshot?: DetachedTaskAuthSnapshot;
  readonly phase: "running" | "interrupting";
  readonly callId: string;
  readonly hookToken: string;
  readonly isAgent?: boolean;
  readonly programCall?: true;
  readonly runId: string;
  readonly sequence: number;
  readonly startedAtMs?: number;
  readonly stepIndex: number;
  readonly toolName: string;
  readonly turnId: string;
}

export interface WorkflowToolDetachedState {
  readonly phase: "detached";
  readonly taskId: string;
  readonly taskKind: "tool" | "agent";
  readonly toolName: string;
  readonly resumable: boolean;
  readonly runId: string;
  readonly hookToken: string;
  readonly started: boolean;
  readonly cancelled?: true;
  readonly activeCalls: readonly WorkflowToolTaskCallRef[];
  readonly heldCommands?: readonly WorkflowToolHeldCommand[];
  readonly usage?: TokenUsage;
}

export type WorkflowToolContinuationState =
  | WorkflowToolStartingState
  | WorkflowToolExecuteRunningState
  | WorkflowToolDetachedState;

export interface WorkflowToolTaskSummary {
  readonly id: string;
  readonly kind: "tool" | "agent";
  readonly name: string;
}

export function packJsonRecord(value: object): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry as JsonValue;
  }
  return out;
}

export function executeRunHookToken(sessionId: string, turnId: string, callId: string): string {
  return `eve:wf-call:${sessionId}:${turnId}:${callId}`;
}

export function taskRunHookToken(sessionId: string, taskId: string): string {
  return `eve:task:${sessionId}:${taskId}`;
}

export function isAgentModelsWorkflowId(workflowId: string | undefined): boolean {
  return workflowId !== undefined && workflowId.endsWith(`//${AGENT_MODELS_SERVE_WORKFLOW_NAME}`);
}

export function splitTaskIdInput(modelInput: JsonObject): {
  readonly input: JsonObject;
  readonly taskId?: string;
} {
  const { [TASK_ID_INPUT]: taskId, ...input } = modelInput;
  return typeof taskId === "string" && !ABSENT_TASK_IDS.has(taskId) ? { input, taskId } : { input };
}

export function generateTaskId(toolName: string, taken: ReadonlySet<string>): string {
  let taskId: string;
  do {
    const suffix = Array.from(
      crypto.getRandomValues(new Uint8Array(6)),
      (byte) => TASK_ID_ALPHABET[byte % 32],
    ).join("");
    taskId = `${toolName}-${suffix}`;
  } while (taken.has(taskId));
  return taskId;
}

export function readWorkflowToolState(
  entry: Pick<ToolContinuation, "kind" | "state">,
): WorkflowToolContinuationState | undefined {
  if (entry.kind !== WORKFLOW_TOOL_CONTINUATION_KIND || !isObject(entry.state)) return undefined;
  const s = entry.state;
  const raw: object = s;
  if (s.phase === "starting" && isNonEmptyString(s.callId) && isNonEmptyString(s.toolName)) {
    return raw as WorkflowToolStartingState;
  }
  if (
    (s.phase === "running" || s.phase === "interrupting") &&
    isNonEmptyString(s.callId) &&
    isNonEmptyString(s.runId) &&
    isNonEmptyString(s.hookToken) &&
    isNonEmptyString(s.toolName)
  ) {
    return raw as WorkflowToolExecuteRunningState;
  }
  if (
    s.phase === "detached" &&
    isNonEmptyString(s.taskId) &&
    isNonEmptyString(s.runId) &&
    isNonEmptyString(s.hookToken) &&
    isNonEmptyString(s.toolName)
  ) {
    return raw as WorkflowToolDetachedState;
  }
  return undefined;
}

export function readWorkflowToolContinuations(state: SessionStateMap | undefined): {
  readonly detached: readonly {
    readonly continuation: ToolContinuation;
    readonly state: WorkflowToolDetachedState;
  }[];
  readonly foreground: readonly {
    readonly continuation: ToolContinuation;
    readonly state: WorkflowToolStartingState | WorkflowToolExecuteRunningState;
  }[];
} {
  const foreground: {
    readonly continuation: ToolContinuation;
    readonly state: WorkflowToolStartingState | WorkflowToolExecuteRunningState;
  }[] = [];
  for (const continuation of foregroundContinuations(state)) {
    const parsed = readWorkflowToolState(continuation);
    if (parsed !== undefined && parsed.phase !== "detached") {
      foreground.push({ continuation, state: parsed });
    }
  }
  const detached: {
    readonly continuation: ToolContinuation;
    readonly state: WorkflowToolDetachedState;
  }[] = [];
  for (const continuation of detachedContinuations(state)) {
    const parsed = readWorkflowToolState(continuation);
    if (parsed !== undefined && parsed.phase === "detached") {
      detached.push({ continuation, state: parsed });
    }
  }
  return { detached, foreground };
}

export function liveWorkflowRuns(
  state: SessionStateMap | undefined,
): readonly WorkflowRunAddress[] {
  const { detached, foreground } = readWorkflowToolContinuations(state);
  const runs: WorkflowRunAddress[] = [];
  for (const entry of foreground) {
    if (entry.state.phase === "running" || entry.state.phase === "interrupting") {
      runs.push({ hookToken: entry.state.hookToken, runId: entry.state.runId });
    }
  }
  for (const entry of detached) {
    runs.push({ hookToken: entry.state.hookToken, runId: entry.state.runId });
  }
  return runs;
}

export function activeWorkflowRunCallIds(state: SessionStateMap | undefined): readonly string[] {
  return readWorkflowToolContinuations(state).foreground.map(({ state: s }) => s.callId);
}

export function isActiveWorkflowTaskRun(
  state: SessionStateMap | undefined,
  taskId: string,
  runId: string,
): boolean {
  if (storedProjection(state).view?.tasks[taskId]?.status === "ended") return false;
  const { detached } = readWorkflowToolContinuations(state);
  return detached.some(
    ({ state: s }) => s.taskId === taskId && s.runId === runId && s.cancelled !== true,
  );
}

export function hasWorkingDetachedTasks(state: SessionStateMap | undefined): boolean {
  return holdingDetachedTaskIds(detachedContinuations(state)).length > 0;
}

export function workingDetachedWorkflowTasks(
  state: SessionStateMap | undefined,
): readonly WorkflowToolDetachedState[] {
  return readWorkflowToolContinuations(state)
    .detached.map(({ state: s }) => s)
    .filter((s) => s.cancelled !== true && s.activeCalls.length > 0);
}

export function idleResumableWorkflowTaskIds(
  state: SessionStateMap | undefined,
  options: { readonly includeAgents?: boolean } = {},
): readonly string[] {
  const includeAgents = options.includeAgents ?? true;
  return readWorkflowToolContinuations(state)
    .detached.map(({ state: s }) => s)
    .filter(
      (s) =>
        s.resumable &&
        s.cancelled !== true &&
        s.activeCalls.length === 0 &&
        (includeAgents || s.taskKind !== "agent"),
    )
    .map((s) => s.taskId);
}

export function tasksAwaitingPerson(
  view: SessionView,
  state: SessionStateMap | undefined,
  excludeDeliveryIds: ReadonlySet<string> = new Set(),
): readonly WorkflowToolTaskSummary[] {
  const responded = unsettledResponseInteractionIds(view);
  const answeredTasks = new Set(
    Object.values(view.responses).flatMap((response) => {
      const row = excludeDeliveryIds.has(response.deliveryId)
        ? view.interactions[response.interactionId]
        : undefined;
      const taskId = row === undefined ? undefined : interactionOwner(view, row).taskId;
      return taskId === undefined ? [] : [taskId];
    }),
  );
  return workingDetachedWorkflowTasks(state)
    .filter(
      (task) =>
        task.taskKind === "agent" &&
        !answeredTasks.has(task.taskId) &&
        unansweredTaskRequests(view, task.taskId, responded).length > 0,
    )
    .map((task) => ({ id: task.taskId, kind: task.taskKind, name: task.toolName }));
}

const WORKFLOW_TOOL_INBOX_WAKE_KINDS = new Set([
  "agent-sent",
  "agent-started",
  "outcome",
  "reply",
  "report",
  "request",
  "started",
  "usage",
  "withdraw",
]);

export function isWorkflowToolInboxWakeMessage(
  message: WorkflowToolRunMessage,
): message is WorkflowToolRunMessage {
  return WORKFLOW_TOOL_INBOX_WAKE_KINDS.has(message.kind);
}

export function toWorkflowToolInboxWake(message: WorkflowToolRunMessage): ContinuationWakePayload {
  return {
    callId: message.from.taskId ?? message.from.callId,
    payload: packJsonRecord(message),
  };
}

export function parseWorkflowToolInboxWake(
  wake: ContinuationWakePayload,
): WorkflowToolRunMessage | undefined {
  const payload = wake.payload;
  if (!isObject(payload) || !isObject(payload.from)) return undefined;
  const raw: object = payload;
  const kind = payload.kind;
  if (typeof kind === "string" && WORKFLOW_TOOL_INBOX_WAKE_KINDS.has(kind)) {
    return raw as WorkflowToolRunMessage;
  }
  return undefined;
}

export function isContinuationWakeMessage(
  message: WorkflowToolRunMessage,
): message is WorkflowToolWakeMessage {
  return (
    message.kind === "started" ||
    message.kind === "reply" ||
    message.kind === "usage" ||
    message.kind === "outcome"
  );
}

export function toContinuationWake(message: WorkflowToolWakeMessage): ContinuationWakePayload {
  return {
    callId: message.from.taskId ?? message.from.callId,
    payload: packJsonRecord(message),
  };
}

export function parseWorkflowToolWake(
  wake: ContinuationWakePayload,
): WorkflowToolWakeMessage | undefined {
  const payload = wake.payload;
  if (!isObject(payload) || !isObject(payload.from)) return undefined;
  const raw: object = payload;
  const kind = payload.kind;
  if (kind === "started" || kind === "reply" || kind === "usage" || kind === "outcome") {
    return raw as WorkflowToolWakeMessage;
  }
  return undefined;
}

export function canSupersedeWaitingTasks(
  delivery: DeliverHookPayload,
  serializedContext: Record<string, unknown>,
  turn: SteeringTurn,
): boolean {
  if (!delivery.payloads.some((payload) => payload.message !== undefined)) return false;
  return (
    pendingSessionEnd(serializedContext) === undefined &&
    !hasDelegatedSessionContext(serializedContext) &&
    !(delivery.deliveryMetadata ?? []).some((metadata) => metadata.hook !== undefined) &&
    isSteeringDelivery(delivery, turn, { heldOnPerson: true })
  );
}

export function formatSupersededTasksContext(waiting: readonly WorkflowToolTaskSummary[]): string {
  const list = waiting.map((task) => `${task.name} (${task.id})`).join(", ");
  return waiting.length === 1
    ? `Subagent task ${list} was stopped because its pending request went unanswered when the user sent a new message. If the new message still needs that work, start a new subagent task.`
    : `Subagent tasks ${list} were stopped because their pending requests went unanswered when the user sent a new message. If the new message still needs that work, start new subagent tasks.`;
}
