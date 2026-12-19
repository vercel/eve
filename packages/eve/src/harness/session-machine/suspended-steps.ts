import type { ModelMessage, ToolCallPart } from "ai";

import type { SkillLoadProvenance } from "#shared/step-catalog.js";
import { TASK_WAIT_DEFAULT_TIMEOUT_MS, type TaskToolCall } from "#protocol/task-calls.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import {
  inWorkPhase,
  isWorkBatchComplete,
  isWorkSettled,
  readyPhaseOf,
  reduceWorkPhase,
  settledPhaseOf,
} from "#kernel/work-phase.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type {
  ApprovalAsk,
  ApprovalHold,
  Batch,
  PhaseOf,
  StepCoordinates,
  TurnState,
  Work,
  WorkPhase,
  WorkToolResultPart,
} from "./state.js";

type ToolResponsePart = Extract<ModelMessage, { role: "tool" }>["content"][number];
export type ToolResultPart = Extract<ToolResponsePart, { type: "tool-result" }>;

export function addBatch(turn: TurnState, batch: Batch): TurnState {
  return { ...turn, batches: [...turn.batches, batch] };
}

export function workSignIns(work: Work): PhaseOf<"awaiting_sign_in">["signIns"] {
  return inWorkPhase(work, "awaiting_sign_in") ? work.phase.signIns : [];
}

function withPhase(work: Work, phase: WorkPhase): Work {
  return { ...work, phase };
}

export function settledPhase(
  result: WorkToolResultPart["output"],
  skillLoad?: SkillLoadProvenance,
): PhaseOf<"settled"> {
  return settledPhaseOf(result, skillLoad);
}

export function readyPhase(clearing: Omit<PhaseOf<"ready">, "kind">): PhaseOf<"ready"> {
  return readyPhaseOf(clearing);
}

export function isBatchComplete(batch: Batch): boolean {
  return isWorkBatchComplete(batch.work);
}

export function batchRunningTasks(batch: Batch): readonly RuntimeWorkflowTaskRequest[] {
  return Object.values(batch.work).flatMap((work) =>
    inWorkPhase(work, "running_task") ? [work.phase.task] : [],
  );
}

export function batchPendingTaskToolCalls(batch: Batch): readonly TaskToolCall[] {
  return Object.entries(batch.work).flatMap(([callId, work]): TaskToolCall[] => {
    if (isWorkSettled(work)) return [];
    const { input, toolName } = work.call;
    if (toolName === TASK_CANCEL_TOOL_NAME) {
      return [{ callId, kind: TASK_CANCEL_TOOL_NAME, taskId: String(input.taskId) }];
    }
    if (toolName === TASK_WAIT_TOOL_NAME) {
      return [
        {
          callId,
          kind: TASK_WAIT_TOOL_NAME,
          timeoutMs:
            typeof input.timeoutSeconds === "number"
              ? input.timeoutSeconds * 1_000
              : TASK_WAIT_DEFAULT_TIMEOUT_MS,
        },
      ];
    }
    return [];
  });
}

export function batchContinuations(batches: readonly Batch[]): readonly ToolContinuation[] {
  return batches.flatMap((batch) =>
    Object.entries(batch.work).flatMap(([callId, work]) =>
      inWorkPhase(work, "running_driver") ? [{ callId, ...work.phase.driver }] : [],
    ),
  );
}

export function workApprovalAsk(callId: string, work: Work): ApprovalAsk | undefined {
  if (!inWorkPhase(work, "awaiting_approval")) return undefined;
  const { callerOnly, expiresAfterMs, interactionId, remember, request } = work.phase.approval;
  return {
    call: {
      callId,
      input: work.call.input,
      toolName: work.call.toolName,
      ...(work.call.version !== undefined && { version: work.call.version }),
    },
    ...(callerOnly === true && { callerOnly: true as const }),
    ...(expiresAfterMs !== undefined && { expiresAfterMs }),
    interactionId,
    ...(remember !== undefined && { remember }),
    request,
  };
}

export function batchApprovalAsks(batch: Batch): readonly ApprovalAsk[] {
  return Object.entries(batch.work).flatMap(([callId, work]) => {
    const ask = workApprovalAsk(callId, work);
    return ask === undefined ? [] : [ask];
  });
}

export function approvalHold(
  ask: ApprovalAsk,
  responseAuth: boolean,
): PhaseOf<"awaiting_approval"> {
  const approval: ApprovalHold = {
    ...(ask.callerOnly === true && { callerOnly: true as const }),
    ...(ask.expiresAfterMs !== undefined && { expiresAfterMs: ask.expiresAfterMs }),
    interactionId: ask.interactionId,
    ...(ask.remember !== undefined && { remember: ask.remember }),
    request: ask.request,
    ...(responseAuth && { responseAuth: true as const }),
  };
  return { approval, kind: "awaiting_approval" };
}

export function updateBatchWork(batch: Batch, callId: string, update: (work: Work) => Work): Batch {
  const current = batch.work[callId];
  if (current === undefined) return batch;
  const next = update(current);
  return next === current ? batch : { ...batch, work: { ...batch.work, [callId]: next } };
}

export function setWorkPhase(
  batch: Batch,
  callId: string,
  phase: (work: Work) => WorkPhase,
): Batch {
  return updateBatchWork(batch, callId, (work) => withPhase(work, phase(work)));
}

export function createBatch(input: {
  readonly event: StepCoordinates;
  readonly messages: readonly ModelMessage[];
  readonly requests?: readonly ApprovalAsk[];
  readonly tasks?: readonly RuntimeWorkflowTaskRequest[];
  readonly endsTurn?: true;
  readonly excludedTools?: readonly string[];
  readonly owner?: string;
  readonly requester?: Batch["requester"];
  readonly responseAuthRequiredRequestIds?: readonly string[];
}): Batch {
  const work: Record<string, Work> = {};
  for (const message of input.messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.providerExecuted !== true) {
        work[part.toolCallId] = {
          call: { input: asJsonObject(part.input), toolName: part.toolName },
          phase: { kind: "pending" },
        };
      }
    }
  }
  for (const message of input.messages) {
    if (
      (message.role !== "tool" && message.role !== "assistant") ||
      typeof message.content === "string"
    )
      continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const existing = work[part.toolCallId];
      if (existing === undefined) continue;
      const skillLoad =
        "skillLoad" in part
          ? (part as { readonly skillLoad?: SkillLoadProvenance }).skillLoad
          : undefined;
      work[part.toolCallId] = withPhase(existing, settledPhase(part.output, skillLoad));
    }
  }
  const responseAuth = new Set(input.responseAuthRequiredRequestIds ?? []);
  for (const ask of input.requests ?? []) {
    const { callId, ...call } = ask.call;
    const existing = work[callId];
    work[callId] = {
      call,
      phase: reduceWorkPhase(existing?.phase ?? { kind: "pending" }, {
        approval: approvalHold(ask, responseAuth.has(ask.interactionId)).approval,
        type: "request_approval",
      }),
    };
  }
  for (const task of input.tasks ?? []) {
    const existing = work[task.callId];
    work[task.callId] = {
      call: existing?.call ?? { input: task.input, toolName: task.toolName },
      phase: reduceWorkPhase(existing?.phase ?? { kind: "pending" }, {
        task,
        type: "start_task",
      }),
    };
  }
  const assistant = input.messages.flatMap((message): ModelMessage[] => {
    if (message.role !== "tool") return [message];
    const kept = message.content.filter(
      (part) => part.type !== "tool-result" || !Object.hasOwn(work, part.toolCallId),
    );
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
  return {
    assistant,
    ...(input.endsTurn === true && { endsTurn: true as const }),
    ...(input.excludedTools !== undefined && { excludedTools: input.excludedTools }),
    key: input.event,
    ...(input.owner !== undefined && { owner: input.owner }),
    ...(input.requester !== undefined && { requester: input.requester }),
    work,
  };
}

export function renderBatchTranscript(
  batch: Batch,
  fallback?: (callId: string) => string,
): ModelMessage[] {
  const rendered = new Set<string>();
  const messages: ModelMessage[] = [];
  let pending: { readonly callId: string; readonly toolName: string }[] = [];

  const toPart = (callId: string, toolName: string, work: Work): ToolResultPart | undefined => {
    const settled = isWorkSettled(work) ? work.phase : undefined;
    if (settled === undefined && fallback === undefined) return undefined;
    rendered.add(callId);
    return {
      output: settled?.result ?? { type: "text", value: fallback!(callId) },
      ...(settled?.skillLoad !== undefined && { skillLoad: settled.skillLoad }),
      toolCallId: callId,
      toolName,
      type: "tool-result",
    } as ToolResultPart;
  };

  const flush = (existingTool?: Extract<ModelMessage, { role: "tool" }>) => {
    const parts = pending.flatMap(({ callId, toolName }) => {
      const work = batch.work[callId];
      const part = work === undefined ? undefined : toPart(callId, toolName, work);
      return part === undefined ? [] : [part];
    });
    pending = [];
    if (existingTool !== undefined) {
      messages.push(
        parts.length === 0
          ? existingTool
          : { ...existingTool, content: [...existingTool.content, ...parts] },
      );
    } else if (parts.length > 0) {
      messages.push({ content: parts, role: "tool" });
    }
  };

  for (const message of batch.assistant) {
    if (message.role === "assistant") {
      messages.push(message);
      if (typeof message.content !== "string") {
        for (const part of message.content) {
          if (part.type === "tool-call" && part.providerExecuted !== true) {
            pending.push({ callId: part.toolCallId, toolName: part.toolName });
          }
        }
      }
      continue;
    }
    if (message.role === "tool" && pending.length > 0) {
      flush(message);
      continue;
    }
    if (pending.length > 0) flush();
    messages.push(message);
  }
  if (pending.length > 0) flush();

  const orphans = Object.entries(batch.work).flatMap(([callId, work]) => {
    if (rendered.has(callId)) return [];
    const part = toPart(callId, work.call.toolName, work);
    return part === undefined ? [] : [part];
  });
  if (orphans.length > 0) messages.push({ content: orphans, role: "tool" });
  return messages;
}

export function withResult(
  messages: readonly ModelMessage[],
  result: ToolResultPart,
): ModelMessage[] {
  const next = [...messages];
  const asking = findCall(next, result.toolCallId);
  if (asking === undefined) {
    next.push({ content: [result], role: "tool" });
    return next;
  }
  const part = { ...result, toolName: asking.call.toolName };
  let end = asking.index + 1;
  while (next[end]?.role === "assistant") end += 1;
  const following = next[end];
  if (following?.role === "tool") {
    next[end] = { ...following, content: [...following.content, part] };
  } else {
    next.splice(end, 0, { content: [part], role: "tool" });
  }
  return next;
}

function findCall(
  messages: readonly ModelMessage[],
  callId: string,
): { readonly call: ToolCallPart; readonly index: number } | undefined {
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const call = message.content.find(
      (content): content is ToolCallPart =>
        content.type === "tool-call" && content.toolCallId === callId,
    );
    if (call !== undefined) return { call, index };
  }
  return undefined;
}

function asJsonObject(value: unknown): JsonObject {
  return isObject(value) && !Array.isArray(value) ? (value as JsonObject) : {};
}
