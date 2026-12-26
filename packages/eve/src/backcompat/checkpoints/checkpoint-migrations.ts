import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import {
  importPreV27Checkpoint,
  isPreV27CheckpointVersion,
  type PreV27Checkpoint,
} from "#backcompat/v26/pre-v27-checkpoint.js";
import { CheckpointRefusal, refuse } from "#backcompat/checkpoints/checkpoint-refusal.js";
import { REACTIONS_STATE_KEY } from "#definitions/continuation.js";
import { renderTaskResults } from "#execution/tasks/render.js";
import {
  isValidAuthSnapshot,
  TASK_CANCEL_REASON,
  type WorkflowToolHeldCommand,
} from "#execution/tools/workflow/continuation-state.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  frameworkMessageKindForStepInput,
  markFrameworkStepInput,
} from "#harness/messages.js";
import type { HarnessStepInput } from "#harness/types.js";
import { isObject } from "#shared/guards.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import {
  DELIVERY_IDEMPOTENCY_WINDOW,
  MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH,
} from "#channel/delivery-idempotency.js";

export const MIN_SESSION_CHECKPOINT_VERSION = 18;

export type SessionCheckpointMigration =
  | { readonly kind: "current"; readonly checkpoint: SessionCheckpoint }
  | { readonly kind: "pre-v27"; readonly imported: PreV27Checkpoint }
  | { readonly kind: "busy"; readonly detail: string }
  | { readonly kind: "incompatible"; readonly detail: string };

type CheckpointRecord = Record<string, unknown>;

const CHECKPOINT_UPGRADES: Readonly<
  Record<number, (checkpoint: CheckpointRecord) => CheckpointRecord>
> = {
  18: (checkpoint) => withDefinitionRecords(withoutStoredPrompt(checkpoint)),
  19: (checkpoint) => withTurnBatches(checkpoint),
  20: (checkpoint) => withoutLegacyRunningWork(checkpoint),
};

const RUNNING_WORK_STATE_KEY = "eve.work";
const WORKFLOW_TOOL_KIND = "workflow-tool";

const OFFERED_CATALOG_TOOLS_KEY = "eve.offeredCatalogTools";
const HISTORY_STATE_KEY = "eve.historyState";
const CATALOG_SLOT = "eve.catalog";
const TURN_STATE_KEY = SESSION_STATE_KEYS.turnState;
const PROJECTION_STATE_KEY = SESSION_STATE_KEYS.sessionProjection;
const HITL_REQUESTS_STATE_KEY = SESSION_STATE_KEYS.hitlRequests;
const TOOL_EXECUTION_DENIED_MESSAGE = "Tool execution was denied.";

function activeTurnIdFromProjection(projection: unknown): string | undefined {
  if (!isObject(projection)) return undefined;
  const turns =
    isObject(projection.view) && isObject(projection.view.turns)
      ? projection.view.turns
      : isObject(projection.turns)
        ? projection.turns
        : undefined;
  if (turns === undefined) return undefined;
  for (const [turnId, row] of Object.entries(turns)) {
    if (
      isObject(row) &&
      (row.status === "running" || row.status === "open" || row.status === "active")
    )
      return turnId;
  }
  return undefined;
}

const LEGACY_COMPLETED_TASK_RESULT_NOTICE =
  "This background task completed before a runtime upgrade and its raw output was omitted during migration. Re-run the task if its result is still needed.";
const LEGACY_FAILED_TASK_RESULT_NOTICE =
  "This background task failed before a runtime upgrade and its raw error details were omitted during migration. Re-run the task if still needed.";
const LEGACY_HELD_CALL_DROPPED_NOTICE =
  "A queued call for this background task was cancelled during a runtime upgrade because its original authorization context was unavailable. Re-run the task if still needed.";

function migrateLegacyHeldCommands(rawHeld: unknown): {
  readonly commands: WorkflowToolHeldCommand[];
  readonly droppedCallIds: readonly string[];
} {
  if (!Array.isArray(rawHeld)) return { commands: [], droppedCallIds: [] };
  const commands: WorkflowToolHeldCommand[] = [];
  const droppedCallIds: string[] = [];
  for (const item of rawHeld) {
    if (!isObject(item) || typeof item.kind !== "string") continue;
    if (item.kind === "cancel") {
      commands.push({
        kind: "cancel",
        reason: typeof item.reason === "string" ? item.reason : TASK_CANCEL_REASON,
      });
      continue;
    }
    if (item.kind === "call" && isObject(item.call) && typeof item.call.callId === "string") {
      const call = item.call;
      const callId = item.call.callId;
      if (!isValidAuthSnapshot(call.auth) || !isObject(call.agentContext)) {
        droppedCallIds.push(callId);
        continue;
      }
      commands.push({
        agentContext: structuredClone(call.agentContext) as JsonObject,
        auth: structuredClone(call.auth),
        callId,
        ...(call.executeInput !== undefined && { executeInput: call.executeInput as JsonValue }),
        input: isObject(call.input) ? (call.input as JsonObject) : {},
        kind: "call",
        sequence: typeof call.sequence === "number" ? call.sequence : 0,
        stepIndex: typeof call.stepIndex === "number" ? call.stepIndex : 0,
        turnId: typeof call.turnId === "string" ? call.turnId : "",
      });
    }
  }
  return { commands, droppedCallIds };
}

function withoutLegacyRunningWork(checkpoint: CheckpointRecord): CheckpointRecord {
  const sessionState = checkpoint.sessionState;
  if (!isObject(sessionState) || !isObject(sessionState.snapshot)) return checkpoint;
  const snapshot = sessionState.snapshot;
  if (!isObject(snapshot.session) || !isObject(snapshot.session.state)) return checkpoint;
  const state = snapshot.session.state;
  const rawWork = state[RUNNING_WORK_STATE_KEY];
  if (rawWork === undefined) return checkpoint;

  const { [RUNNING_WORK_STATE_KEY]: _dropped, ...restState } = state;
  const rawTurn = isObject(restState[TURN_STATE_KEY])
    ? (restState[TURN_STATE_KEY] as CheckpointRecord)
    : undefined;
  const existingBatches = Array.isArray(rawTurn?.batches) ? rawTurn.batches : [];
  const existingDetached = Array.isArray(rawTurn?.detached) ? [...rawTurn.detached] : [];
  const detachedIds = new Set(
    existingDetached.flatMap((entry) =>
      isObject(entry) && typeof entry.callId === "string" ? [entry.callId] : [],
    ),
  );

  const migratedDetached: CheckpointRecord[] = [];
  const pendingResults: {
    readonly body: string;
    readonly status: "completed" | "failed";
    readonly taskId: string;
    readonly tool: string;
  }[] = [];

  if (isObject(rawWork) && Array.isArray(rawWork.tasks)) {
    for (const task of rawWork.tasks) {
      if (!isObject(task) || typeof task.id !== "string" || typeof task.name !== "string") {
        continue;
      }
      if (Array.isArray(task.results)) {
        for (const result of task.results) {
          if (!isObject(result)) continue;
          if (result.status === "completed") {
            pendingResults.push({
              body: LEGACY_COMPLETED_TASK_RESULT_NOTICE,
              status: "completed",
              taskId: task.id,
              tool: task.name,
            });
          } else if (result.status === "failed") {
            pendingResults.push({
              body: LEGACY_FAILED_TASK_RESULT_NOTICE,
              status: "failed",
              taskId: task.id,
              tool: task.name,
            });
          }
        }
      }
      if (
        !isObject(task.run) ||
        typeof task.run.runId !== "string" ||
        typeof task.run.hookToken !== "string" ||
        detachedIds.has(task.id)
      ) {
        continue;
      }
      const { commands: heldCommands, droppedCallIds } = migrateLegacyHeldCommands(task.held);
      const droppedSet = new Set(droppedCallIds);
      for (const _droppedId of droppedCallIds) {
        pendingResults.push({
          body: LEGACY_HELD_CALL_DROPPED_NOTICE,
          status: "failed",
          taskId: task.id,
          tool: task.name,
        });
      }
      const calls = Array.isArray(task.calls)
        ? task.calls.filter(
            (call): call is { callId: string; turnId: string } =>
              isObject(call) &&
              typeof call.callId === "string" &&
              typeof call.turnId === "string" &&
              !droppedSet.has(call.callId),
          )
        : [];
      const cancelled = task.cancelled === true;
      const resumable = task.resumable === true;
      const taskKind = task.kind === "agent" ? "agent" : "tool";
      const status = cancelled ? "cancelled" : calls.length > 0 ? "working" : "idle";
      if (!cancelled && !resumable && calls.length === 0) continue;
      detachedIds.add(task.id);
      migratedDetached.push({
        callId: task.id,
        detached: true,
        kind: WORKFLOW_TOOL_KIND,
        onSteer: "keep",
        state: {
          activeCalls: calls,
          ...(cancelled && { cancelled: true }),
          ...(heldCommands.length > 0 && { heldCommands }),
          hookToken: task.run.hookToken,
          phase: "detached",
          resumable,
          runId: task.run.runId,
          started: task.run.started === true,
          taskId: task.id,
          taskKind,
          toolName: task.name,
          ...(isObject(task.run.usage) && { usage: task.run.usage }),
        },
        task: {
          holdsTurn: status === "working",
          ...(resumable && !cancelled && { keepTaskOpen: true, resumable: true }),
          status,
          taskId: task.id,
          taskKind,
          toolName: task.name,
          ...(status === "working" && { waitingOn: "hook" }),
        },
        version: 1,
        waiting: { hookTokens: [task.run.hookToken] },
      });
    }
  }

  const callRuns = new Map<string, CheckpointRecord>();
  if (isObject(rawWork) && Array.isArray(rawWork.calls)) {
    for (const entry of rawWork.calls) {
      if (
        isObject(entry) &&
        typeof entry.callId === "string" &&
        typeof entry.toolName === "string" &&
        isObject(entry.origin) &&
        typeof entry.origin.turnId === "string" &&
        typeof entry.origin.stepIndex === "number" &&
        isObject(entry.address) &&
        typeof entry.address.runId === "string" &&
        typeof entry.address.hookToken === "string"
      ) {
        callRuns.set(entry.callId, entry);
      }
    }
  }

  const nextBatches =
    callRuns.size === 0
      ? existingBatches
      : existingBatches.map((batch) => {
          if (!isObject(batch) || !isObject(batch.work)) return batch;
          let changed = false;
          const work: Record<string, unknown> = { ...batch.work };
          const keySeq =
            isObject(batch.key) && typeof batch.key.sequence === "number" ? batch.key.sequence : 0;
          for (const [callId, rawEntry] of Object.entries(work)) {
            const run = callRuns.get(callId);
            if (run === undefined || !isObject(rawEntry) || !isObject(rawEntry.phase)) continue;
            if (rawEntry.phase.kind === "settled" || rawEntry.phase.kind === "running_driver")
              continue;
            const origin = run.origin as CheckpointRecord;
            const address = run.address as CheckpointRecord;
            changed = true;
            work[callId] = {
              ...rawEntry,
              phase: {
                driver: {
                  kind: WORKFLOW_TOOL_KIND,
                  onSteer: "cancel",
                  state: {
                    callId,
                    hookToken: address.hookToken,
                    phase: "running",
                    runId: address.runId,
                    sequence: keySeq,
                    stepIndex: origin.stepIndex,
                    toolName: run.toolName,
                    turnId: origin.turnId,
                  },
                  version: 1,
                  waiting: { hookTokens: [address.hookToken] },
                },
                kind: "running_driver",
              },
            };
          }
          return changed ? { ...batch, work } : batch;
        });

  const nextDetached = [...existingDetached, ...migratedDetached];
  let nextQueued = rawTurn?.queued;
  let appendedHistoryMessage: unknown;
  if (pendingResults.length > 0) {
    const block = renderTaskResults(pendingResults);
    const activeTurnId = activeTurnIdFromProjection(restState[PROJECTION_STATE_KEY]);
    const queuedInput = isObject(nextQueued) ? (nextQueued as HarnessStepInput) : undefined;
    const queuedHasNonTaskResult =
      queuedInput?.message !== undefined &&
      frameworkMessageKindForStepInput(queuedInput) !== "task.result";
    if (activeTurnId !== undefined || queuedHasNonTaskResult) {
      const msg = createFrameworkUserMessage("task.result", block);
      appendedHistoryMessage = activeTurnId === undefined ? msg : anchorToTurn(msg, activeTurnId);
    } else if (typeof queuedInput?.message === "string") {
      nextQueued = markFrameworkStepInput(
        { ...queuedInput, message: `${queuedInput.message}\n${block}` },
        "task.result",
      );
    } else {
      nextQueued = markFrameworkStepInput({ ...queuedInput, message: block }, "task.result");
    }
  }

  const nextTurn: CheckpointRecord | undefined =
    rawTurn !== undefined || nextDetached.length > 0 || nextQueued !== undefined
      ? {
          batches: nextBatches,
          remembered: isObject(rawTurn?.remembered) ? rawTurn.remembered : {},
          ...(nextQueued !== undefined && { queued: nextQueued }),
          ...(rawTurn?.next !== undefined && { next: rawTurn.next }),
          ...(nextDetached.length > 0 && { detached: nextDetached }),
        }
      : undefined;

  const topHistory = Array.isArray(checkpoint.history) ? checkpoint.history : undefined;
  const nextTopHistory =
    appendedHistoryMessage !== undefined && topHistory !== undefined
      ? [...topHistory, appendedHistoryMessage]
      : topHistory;
  const sessionHistory = Array.isArray(snapshot.session.history)
    ? snapshot.session.history
    : undefined;
  const nextSessionHistory =
    appendedHistoryMessage !== undefined && topHistory === undefined && sessionHistory !== undefined
      ? [...sessionHistory, appendedHistoryMessage]
      : snapshot.session.history;

  return {
    ...checkpoint,
    ...(topHistory !== undefined && { history: nextTopHistory }),
    sessionState: {
      ...sessionState,
      snapshot: {
        ...snapshot,
        session: {
          ...snapshot.session,
          ...(nextSessionHistory !== undefined && { history: nextSessionHistory }),
          state: {
            ...restState,
            ...(nextTurn !== undefined && { [TURN_STATE_KEY]: nextTurn }),
          },
        },
      },
    },
  };
}

function withTurnBatches(checkpoint: CheckpointRecord): CheckpointRecord {
  const sessionState = checkpoint.sessionState;
  if (!isObject(sessionState) || !isObject(sessionState.snapshot)) return checkpoint;
  const snapshot = sessionState.snapshot;
  if (!isObject(snapshot.session) || !isObject(snapshot.session.state)) return checkpoint;
  const state = snapshot.session.state;
  const rawTurn = state[TURN_STATE_KEY];
  if (!isObject(rawTurn)) return checkpoint;
  if (
    Array.isArray(rawTurn.batches) &&
    rawTurn.suspended === undefined &&
    rawTurn.continuations === undefined &&
    rawTurn.programs === undefined
  ) {
    return checkpoint;
  }
  const projection = state[PROJECTION_STATE_KEY];
  const interactions =
    isObject(projection) && isObject(projection.view) && isObject(projection.view.interactions)
      ? projection.view.interactions
      : {};
  const hitlRequests = state[HITL_REQUESTS_STATE_KEY];
  const responders =
    isObject(hitlRequests) && isObject(hitlRequests.responders) ? hitlRequests.responders : {};
  const drivers = new Map<string, CheckpointRecord>();
  if (Array.isArray(rawTurn.continuations)) {
    for (const entry of rawTurn.continuations) {
      if (!isObject(entry) || typeof entry.callId !== "string") continue;
      const { callId, ...driver } = entry;
      drivers.set(callId, driver);
    }
  }
  if (Array.isArray(rawTurn.programs)) {
    for (const program of rawTurn.programs) {
      if (!isObject(program) || typeof program.callId !== "string" || drivers.has(program.callId))
        continue;
      drivers.set(program.callId, {
        kind: "code-mode",
        onSteer: "cancel",
        state: program,
        version: 1,
      });
    }
  }
  const suspended = Array.isArray(rawTurn.suspended) ? rawTurn.suspended : [];
  const batches = suspended
    .filter(isObject)
    .map((step) => legacyStepToBatch(step, drivers, interactions, responders));
  if (drivers.size > 0) {
    console.warn(
      "[eve:checkpoint.migrations] v19 checkpoint migration dropped unmatched driver entries",
      {
        callIds: [...drivers.keys()],
      },
    );
  }
  const {
    continuations: _continuations,
    programs: _programs,
    suspended: _suspended,
    ...restTurn
  } = rawTurn;
  return {
    ...checkpoint,
    sessionState: {
      ...sessionState,
      snapshot: {
        ...snapshot,
        session: {
          ...snapshot.session,
          state: {
            ...state,
            [TURN_STATE_KEY]: { ...restTurn, batches },
          },
        },
      },
    },
  };
}

function legacyStepToBatch(
  step: CheckpointRecord,
  drivers: Map<string, CheckpointRecord>,
  interactions: CheckpointRecord,
  responders: CheckpointRecord,
): CheckpointRecord {
  const work = new Map<string, { call: CheckpointRecord; phase: CheckpointRecord }>();
  const settled = (callId: string) => work.get(callId)?.phase.kind === "settled";
  const callOf = (call: CheckpointRecord): CheckpointRecord => ({
    input: isObject(call.input) && !Array.isArray(call.input) ? call.input : {},
    toolName: String(call.toolName),
    ...(call.version !== undefined && { version: call.version }),
  });
  const messages = Array.isArray(step.messages) ? step.messages : [];
  for (const message of messages) {
    if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (const part of message.content) {
      if (
        !isObject(part) ||
        part.type !== "tool-call" ||
        part.providerExecuted === true ||
        typeof part.toolCallId !== "string" ||
        typeof part.toolName !== "string"
      )
        continue;
      work.set(part.toolCallId, { call: callOf(part), phase: { kind: "pending" } });
    }
  }
  for (const message of messages) {
    if (
      !isObject(message) ||
      (message.role !== "tool" && message.role !== "assistant") ||
      !Array.isArray(message.content)
    )
      continue;
    for (const part of message.content) {
      if (!isObject(part) || part.type !== "tool-result" || typeof part.toolCallId !== "string")
        continue;
      const existing = work.get(part.toolCallId);
      if (existing === undefined) continue;
      existing.phase = {
        kind: "settled",
        result: part.output,
        ...(part.skillLoad !== undefined && { skillLoad: part.skillLoad }),
      };
    }
  }
  const approvedIds = new Set<string>();
  if (Array.isArray(step.approved)) {
    for (const entry of step.approved) {
      if (!isObject(entry) || !isObject(entry.call) || typeof entry.call.callId !== "string")
        continue;
      const callId = entry.call.callId;
      approvedIds.add(callId);
      const signIns = Array.isArray(entry.signIns) ? entry.signIns.filter(isObject) : [];
      const clearing = {
        ...(entry.interactionId !== undefined && { interactionId: entry.interactionId }),
        ...(entry.responder !== undefined && { responder: entry.responder }),
      };
      work.set(callId, {
        call: callOf(entry.call),
        phase: settled(callId)
          ? work.get(callId)!.phase
          : signIns.length > 0
            ? { ...clearing, kind: "awaiting_sign_in", signIns }
            : { ...clearing, kind: "ready" },
      });
    }
  }
  const responseAuth = new Set(
    Array.isArray(step.responseAuthRequiredRequestIds)
      ? step.responseAuthRequiredRequestIds.filter((id): id is string => typeof id === "string")
      : [],
  );
  if (Array.isArray(step.requests)) {
    for (const ask of step.requests) {
      if (
        !isObject(ask) ||
        !isObject(ask.call) ||
        typeof ask.call.callId !== "string" ||
        typeof ask.interactionId !== "string"
      )
        continue;
      const callId = ask.call.callId;
      const row = Object.hasOwn(interactions, ask.interactionId)
        ? interactions[ask.interactionId]
        : undefined;
      const rowSettled = isObject(row) && row.status === "settled";
      const phase =
        !settled(callId) && !approvedIds.has(callId)
          ? !rowSettled
            ? {
                approval: {
                  ...(ask.callerOnly === true && { callerOnly: true }),
                  interactionId: ask.interactionId,
                  ...(ask.remember !== undefined && { remember: ask.remember }),
                  request: ask.request,
                  ...(responseAuth.has(ask.interactionId) && { responseAuth: true }),
                },
                kind: "awaiting_approval",
              }
            : row.outcome === "declined" || row.outcome === "invalid" || row.outcome === "withdrawn"
              ? {
                  kind: "settled",
                  result: {
                    reason: deniedApprovalReason(row),
                    type: "execution-denied",
                  },
                }
              : row.outcome === "accepted"
                ? acceptedApprovalPhase(ask.interactionId, row, responders)
                : (work.get(callId)?.phase ?? { kind: "pending" })
          : (work.get(callId)?.phase ?? { kind: "pending" });
      work.set(callId, { call: callOf(ask.call), phase });
    }
  }
  if (Array.isArray(step.tasks)) {
    for (const task of step.tasks) {
      if (!isObject(task) || typeof task.callId !== "string") continue;
      const existing = work.get(task.callId);
      work.set(task.callId, {
        call: existing?.call ?? callOf(task),
        phase: settled(task.callId) ? existing!.phase : { kind: "running_task", task },
      });
    }
  }
  for (const [callId, entry] of work) {
    const driver = drivers.get(callId);
    if (driver !== undefined && entry.phase.kind !== "settled") {
      entry.phase = { driver, kind: "running_driver" };
      drivers.delete(callId);
    }
  }
  const assistant = messages.flatMap((message) => {
    if (!isObject(message) || message.role !== "tool" || !Array.isArray(message.content))
      return [message];
    const kept = message.content.filter(
      (part) =>
        !isObject(part) ||
        part.type !== "tool-result" ||
        typeof part.toolCallId !== "string" ||
        !work.has(part.toolCallId),
    );
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
  return {
    assistant,
    ...(step.endsTurn === true && { endsTurn: true }),
    ...(step.excludedTools !== undefined && { excludedTools: step.excludedTools }),
    key: step.event,
    ...(isObject(step.program) &&
      typeof step.program.callId === "string" && { owner: step.program.callId }),
    ...(step.requester !== undefined && { requester: step.requester }),
    work: Object.fromEntries(work),
  };
}

function deniedApprovalReason(row: CheckpointRecord): string {
  if (typeof row.reason === "string" && row.reason.length > 0) return row.reason;
  const reason = isObject(row.response) ? row.response.reason : undefined;
  return typeof reason === "string" && reason.length > 0 ? reason : TOOL_EXECUTION_DENIED_MESSAGE;
}

function acceptedApprovalPhase(
  interactionId: string,
  row: CheckpointRecord,
  responders: CheckpointRecord,
): CheckpointRecord {
  const responseId = isObject(row.cause) ? row.cause.responseId : undefined;
  const pending =
    typeof responseId === "string" && Object.hasOwn(responders, responseId)
      ? responders[responseId]
      : undefined;
  const responder = isObject(pending) ? pending.responder : undefined;
  return { interactionId, kind: "ready", ...(responder !== undefined && { responder }) };
}

function withDefinitionRecords(checkpoint: CheckpointRecord): CheckpointRecord {
  const context = checkpoint.serializedContext;
  if (!isObject(context)) return checkpoint;
  const {
    [OFFERED_CATALOG_TOOLS_KEY]: offered,
    [REACTIONS_STATE_KEY]: reactions,
    ...rest
  } = context;
  const { appended, ...state } = isObject(reactions) ? reactions : {};
  if (offered === undefined && appended === undefined) return checkpoint;
  const slots = isObject(state.slots) ? state.slots : {};
  const latest = isObject(state.latest) ? state.latest : {};
  const catalog = offeredCatalogTools(offered);
  const held = heldInstructions(appended, slots, checkpoint.history);
  const history = isObject(rest[HISTORY_STATE_KEY]) ? rest[HISTORY_STATE_KEY] : {};
  return {
    ...checkpoint,
    serializedContext: {
      ...rest,
      [REACTIONS_STATE_KEY]: {
        ...state,
        latest,
        slots: {
          ...(catalog !== undefined && {
            [CATALOG_SLOT]: {
              digest: "",
              since: typeof latest["*"] === "number" ? latest["*"] : 0,
              value: catalog,
            },
          }),
          ...slots,
        },
      },
      ...(held.length > 0 && {
        [HISTORY_STATE_KEY]: {
          ...history,
          announcements: { ...Object.fromEntries(held), ...(history.announcements as object) },
        },
      }),
    },
  };
}

function heldInstructions(
  appended: unknown,
  slots: CheckpointRecord,
  history: unknown,
): [string, string][] {
  const said = new Set(
    (Array.isArray(history) ? history : []).flatMap((message) =>
      isObject(message) && message.kind === "context.instruction" ? [message.content] : [],
    ),
  );
  return Object.entries(isObject(appended) ? appended : {}).flatMap(([id, digest]) => {
    const slot = slots[id];
    const value = isObject(slot) && isObject(slot.value) ? slot.value : {};
    return typeof digest === "string" && value.role === "user" && said.has(value.content)
      ? [[id, digest] as [string, string]]
      : [];
  });
}

function offeredCatalogTools(offered: unknown): Record<string, JsonValue> | undefined {
  if (!isObject(offered)) return undefined;
  const tools = {
    connections: offered.connections === true,
    searchableSkills: offered.searchableSkills === true,
    skills: offered.skills === true,
    tools: offered.tools === true,
  };
  return Object.values(tools).includes(true) ? tools : undefined;
}

function withoutStoredPrompt(checkpoint: CheckpointRecord): CheckpointRecord {
  const state = checkpoint.sessionState;
  if (!isObject(state) || !isObject(state.snapshot) || !isObject(state.snapshot.session))
    return checkpoint;
  const { agent: _agent, ...session } = state.snapshot.session;
  return { ...checkpoint, sessionState: { ...state, snapshot: { ...state.snapshot, session } } };
}

export function migrateSessionCheckpoint(checkpoint: unknown): SessionCheckpointMigration {
  if (!isObject(checkpoint)) return { kind: "incompatible", detail: "checkpoint is not an object" };
  const { version } = checkpoint;
  if (isPreV27CheckpointVersion(version)) {
    const result = importPreV27Checkpoint({ ...checkpoint, version });
    if (result.kind !== "pre-v27") return result;
    const { imported } = result;
    const upgraded = withDefinitionRecords(imported.checkpoint);
    if (!isCurrentCheckpoint(upgraded)) {
      return { kind: "incompatible", detail: `checkpoint version ${version} is incomplete` };
    }
    return { kind: "pre-v27", imported: { ...imported, checkpoint: upgraded } };
  }
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < MIN_SESSION_CHECKPOINT_VERSION ||
    version > SESSION_CHECKPOINT_VERSION
  ) {
    return {
      kind: "incompatible",
      detail: `checkpoint version ${JSON.stringify(version)} is outside the supported ranges: 10-17 import, ${MIN_SESSION_CHECKPOINT_VERSION}-${SESSION_CHECKPOINT_VERSION} upgrade`,
    };
  }
  let current: CheckpointRecord = checkpoint;
  try {
    for (let from = version; from < SESSION_CHECKPOINT_VERSION; from++) {
      const upgrade = CHECKPOINT_UPGRADES[from];
      if (upgrade === undefined) refuse(`no upgrade from checkpoint version ${from}`);
      current = { ...upgrade(current), version: from + 1 };
    }
  } catch (error) {
    if (!(error instanceof CheckpointRefusal)) throw error;
    return { kind: "incompatible", detail: `checkpoint version ${version}: ${error.message}` };
  }
  if (!isCurrentCheckpoint(current)) {
    return { kind: "incompatible", detail: `checkpoint version ${version} is incomplete` };
  }
  return { kind: "current", checkpoint: current };
}

function isCurrentCheckpoint(value: unknown): value is SessionCheckpoint {
  return (
    isObject(value) &&
    value.version === SESSION_CHECKPOINT_VERSION &&
    Array.isArray(value.admittedDeliveryKeys) &&
    value.admittedDeliveryKeys.length <= DELIVERY_IDEMPOTENCY_WINDOW &&
    value.admittedDeliveryKeys.every(
      (key) =>
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH,
    ) &&
    Array.isArray(value.history) &&
    isObject(value.serializedContext) &&
    isObject(value.sessionState)
  );
}
