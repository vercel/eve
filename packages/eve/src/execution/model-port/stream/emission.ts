import type {
  ModelMessage,
  TextStreamPart,
  ToolSet,
  TypedToolCall,
  TypedToolError,
  TypedToolResult,
} from "ai";

import { hasNativeAsyncContext } from "#context/container.js";

import {
  createInvalidToolCallInputError,
  createRejectedToolCallError,
  isInvalidToolCall,
  resolveProviderToolCallRequest,
} from "#execution/tool-port/tool-call-input-errors.js";
import { normalizeModelStreamError } from "#execution/model-port/call/errors.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import {
  createPresentedRuntimeActionRequestFromToolCall,
  projectToolLabel,
  type RuntimeActionRequestProjection,
} from "#execution/tool-port/action-presentation.js";
import type { CoordinationToolCall } from "#execution/tool-port/coordination.js";
import {
  createRuntimeToolResultFromStepResult,
  createRuntimeToolResultFromToolError,
  createToolResultMessagePartFromToolError,
  type ToolCallError,
} from "#harness/action-result-helpers.js";
import { announcedKind } from "#harness/call-facts.js";
import {
  type AssistantStepFinishReason,
  normalizeAssistantStepFinishReason,
} from "#harness/finish-reason.js";
import { eventsOf } from "#harness/publication.js";
import { requestCall, requestProviderCalls, settleCall } from "#harness/session-machine/calls.js";
import { completeParts } from "#harness/session-machine/content.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { HarnessEmitFn, HarnessToolLookup, SessionPublication } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { isProgressType } from "#protocol/session-events/catalog.js";
import type { Progress } from "#protocol/session-events/facts.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type { RuntimeToolResultActionResult } from "#shared/runtime-action-types.js";
import type { JsonObject } from "#shared/json.js";

type InlineToolResultPart = Extract<
  Extract<ModelMessage, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>;

const MAX_PENDING_EVENTS = 64;
const MAX_PENDING_DELTA_CHARACTERS = 64 * 1024;

interface PendingEmission {
  deltaChars: number;
  deltaParts?: string[];
  event: SessionEvent;
  messages?: readonly ModelMessage[];
  publication?: SessionPublication;
  reject?: (error: unknown) => void;
  resolve?: () => void;
  sourceEvents: number;
}

interface EmittedStreamContent {
  readonly invalidInputToolCallIds: ReadonlySet<string>;
  readonly trailingInlineToolResultParts: readonly InlineToolResultPart[];
}

interface StreamActionEmissionOptions {
  readonly excludedActionToolNames: ReadonlySet<string>;
  readonly held?: boolean;
  readonly finalReplyOnly?: boolean;
  readonly sessionCall: (callId: string) => CallRow | undefined;
  readonly tools: HarnessToolLookup;
  readonly interruptSignal?: AbortSignal;
  readonly onToolCall?: (toolCall: TypedToolCall<ToolSet>, publish: HarnessEmitFn) => void;
}

function createCoalescingEmitter(emitFn: HarnessEmitFn) {
  if (!hasNativeAsyncContext) {
    let failed = false;
    let failure: unknown;
    const emit = async (publication: SessionPublication, messages?: readonly ModelMessage[]) => {
      if (failed) throw failure;
      try {
        await emitFn(publication, messages);
      } catch (error) {
        failed = true;
        failure = error;
        throw error;
      }
    };
    return {
      emit,
      emitAndAwait: emit,
      failureSignal: undefined,
      async drain() {
        if (failed) throw failure;
      },
    };
  }
  const pending: PendingEmission[] = [];
  const capacityWaiters = new Set<() => void>();
  const idleWaiters = new Set<() => void>();
  const failureController = new AbortController();
  let pendingChars = 0;
  let pendingCount = 0;
  let failure: unknown;
  let failed = false;
  let pumping = false;

  const hasCapacity = () =>
    pendingCount < MAX_PENDING_EVENTS && pendingChars < MAX_PENDING_DELTA_CHARACTERS;
  const wake = (waiters: Set<() => void>) => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };

  const pump = async () => {
    if (pumping || failed) return;
    pumping = true;
    while (pending.length > 0) {
      const next = pending.shift()!;
      pendingChars -= next.deltaChars;
      pendingCount -= next.sourceEvents;
      if (hasCapacity()) wake(capacityWaiters);
      try {
        await emitFn(
          next.publication ??
            ((next.deltaParts === undefined
              ? next.event
              : {
                  ...next.event,
                  data: { ...next.event.data, delta: next.deltaParts.join("") },
                }) as Progress),
          next.messages,
        );
        next.resolve?.();
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
          failureController.abort(error);
        }
        next.reject?.(error);
        for (const dropped of pending) dropped.reject?.(error);
        pending.length = 0;
        pendingChars = 0;
        pendingCount = 0;
        wake(capacityWaiters);
        break;
      }
    }
    pumping = false;
    wake(idleWaiters);
  };

  const emit = async (publication: SessionPublication) => {
    if (failed) throw failure;
    const events = eventsOf(publication);
    const event = events[0];
    if (event === undefined) return;
    const delta =
      event.type === "content.delta" || event.type === "call.input" ? event.data.delta : undefined;
    const last = events.length === 1 ? pending.at(-1) : undefined;
    const canMerge =
      last !== undefined &&
      last.publication === undefined &&
      ((last.event.type === "content.delta" &&
        event.type === "content.delta" &&
        last.event.data.partId === event.data.partId) ||
        (last.event.type === "call.input" &&
          event.type === "call.input" &&
          last.event.data.callId === event.data.callId));
    if (canMerge) {
      (last.deltaParts ??= [
        (last.event as Extract<SessionEvent, { type: "content.delta" | "call.input" }>).data.delta,
      ]).push(delta!);
      last.deltaChars += delta!.length;
      last.sourceEvents += 1;
    } else {
      pending.push({
        deltaChars: delta?.length ?? 0,
        event,
        ...((events.length > 1 || !isProgressType(event.type)) && { publication }),
        sourceEvents: events.length,
      });
    }
    pendingChars += delta?.length ?? 0;
    pendingCount += events.length;
    void pump();
    if (!hasCapacity()) await new Promise<void>((resolve) => capacityWaiters.add(resolve));
    if (failed) throw failure;
  };

  const emitAndAwait = async (
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
  ) => {
    if (failed) throw failure;
    const events = eventsOf(publication);
    const event = events[0];
    if (event === undefined) return;
    const settled = new Promise<void>((resolve, reject) => {
      pending.push({
        deltaChars: 0,
        event,
        ...(messages !== undefined && { messages }),
        publication,
        reject,
        resolve,
        sourceEvents: events.length,
      });
    });
    pendingCount += events.length;
    void pump();
    await settled;
  };

  return {
    emit,
    emitAndAwait,
    failureSignal: failureController.signal,
    async drain() {
      void pump();
      if (pumping || pending.length > 0)
        await new Promise<void>((resolve) => idleWaiters.add(resolve));
      if (failed) throw failure;
    },
  };
}

export async function emitStreamContent(
  emitFn: HarnessEmitFn,
  state: TurnPosition,
  fullStream: AsyncIterable<TextStreamPart<ToolSet>>,
  options?: StreamActionEmissionOptions,
): Promise<EmittedStreamContent> {
  const emitter = createCoalescingEmitter(emitFn);
  let drain: Promise<void> | undefined;
  const coordinatedPublish: HarnessEmitFn = async (publication, messages) => {
    if (drain === undefined) return await emitter.emitAndAwait(publication, messages);
    await drain;
    return await emitFn(publication, messages);
  };
  const runId = state.runId ?? `${state.turnId}.run`;
  const scope = { runId, turnId: state.turnId };
  const pendingProvider = new Map<string, RuntimeActionRequestProjection>();
  let providerTimer: ReturnType<typeof setTimeout> | undefined;
  let providerFlush: Promise<void> = Promise.resolve();
  let providerError: unknown;

  const emitPendingProviders = async () => {
    if (pendingProvider.size === 0) return;
    const actions = [...pendingProvider.values()];
    pendingProvider.clear();
    await emitter.emit(
      requestProviderCalls(
        actions.map(({ action, presentationLabel: label, hidden }) => ({
          action,
          hidden,
          label,
          owner: { runId },
        })),
      ),
    );
  };

  const flushProviders = async () => {
    if (providerTimer !== undefined) {
      clearTimeout(providerTimer);
      providerTimer = undefined;
    }
    await providerFlush;
    if (providerError !== undefined) throw providerError;
    await emitPendingProviders();
  };

  const observeProvider = async (action: RuntimeActionRequestProjection) => {
    pendingProvider.set(action.action.callId, action);
    if (!hasNativeAsyncContext) {
      await emitPendingProviders();
      return;
    }
    if (providerTimer !== undefined) return;
    providerTimer = setTimeout(() => {
      providerTimer = undefined;
      providerFlush = providerFlush.then(emitPendingProviders).catch((error: unknown) => {
        providerError ??= error;
      });
    }, 0);
  };

  let partCount = 0;
  let finishReason: AssistantStepFinishReason = "stop";
  let streamError: Error | undefined;
  const parts = {
    reasoning: { id: undefined as string | undefined, text: "" },
    text: { id: undefined as string | undefined, text: "" },
  };
  const emittedActionCallIds = new Set<string>();
  const emittedActionResultCallIds = new Set<string>();
  const invalidInputToolCallIds = new Set<string>();
  const trailingInlineToolResultParts: InlineToolResultPart[] = [];
  const actionInputs = new Map<string, JsonObject>();
  const streamingActionInputs = new Map<string, { toolName: string; announced: boolean }>();

  const textPhaseBefore = (toolName: string): "narration" | "reply" =>
    toolName === TASK_WAIT_TOOL_NAME && options?.finalReplyOnly !== true ? "reply" : "narration";

  const pushDelta = async (kind: "reasoning" | "text", delta: string) => {
    const buf = parts[kind];
    buf.text += delta;
    const fresh = buf.id === undefined;
    const partId = (buf.id ??= `${runId}.${partCount++}`);
    await emitter.emit(
      fresh
        ? { data: { delta, kind, partId }, scope, type: "content.delta" }
        : { data: { delta, partId }, type: "content.delta" },
    );
  };

  const flushPart = async (
    kind: "reasoning" | "text",
    phase: "narration" | "reply" = "narration",
  ) => {
    const buf = parts[kind];
    if (kind === "text" && buf.text.trim().length === 0) return;
    if (buf.id !== undefined && buf.text.trim().length > 0) {
      await emitter.emit(completeParts([{ kind, partId: buf.id, phase, runId, value: buf.text }]));
    }
    buf.id = undefined;
    buf.text = "";
  };

  const emitActionResult = async (result: RuntimeToolResultActionResult) => {
    if (emittedActionResultCallIds.has(result.callId)) return;
    emittedActionResultCallIds.add(result.callId);
    const label =
      result.isError === true
        ? undefined
        : projectToolLabel(
            options?.tools.get(result.toolName),
            "complete",
            actionInputs.get(result.callId),
            result.output,
          );
    await emitter.emit(settleCall(result, { label }));
  };

  const emitInvalidCall = async (toolError: ToolCallError, sdkRejected = false) => {
    await flushPart("text");
    const { toolCallId: callId, toolName } = toolError;
    invalidInputToolCallIds.add(callId);
    emittedActionCallIds.add(callId);
    const result = createRuntimeToolResultFromToolError(toolError);
    await emitter.emit(
      requestCall({
        action: { callId, input: {}, kind: "tool-call", toolName },
        hidden: options?.tools.get(toolName)?.label === false,
        inputError: {
          code: "INVALID_TOOL_INPUT",
          message: String(result.output),
        },
        owner: { runId },
      }),
    );
    await emitActionResult(result);
    if (!sdkRejected) {
      trailingInlineToolResultParts.push(createToolResultMessagePartFromToolError(toolError));
    }
  };

  const collectProviderToolCall = async (toolCall: CoordinationToolCall) => {
    if (emittedActionCallIds.has(toolCall.toolCallId)) return;
    emittedActionCallIds.add(toolCall.toolCallId);
    const resolved = resolveProviderToolCallRequest(toolCall, options?.tools ?? new Map());
    if (resolved.toolError !== undefined) return emitInvalidCall(resolved.toolError);
    await flushPart("text");
    actionInputs.set(resolved.request.action.callId, resolved.request.action.input);
    await observeProvider(resolved.request);
  };

  const settleProviderCall = async (
    toolCall: CoordinationToolCall,
    result: RuntimeToolResultActionResult,
  ) => {
    const held = options?.sessionCall(toolCall.toolCallId);
    if (held?.status === "settled") return;
    if (held === undefined) await collectProviderToolCall(toolCall);
    await flushProviders();
    await emitActionResult(result);
  };

  const emitToolCall = async (toolCall: TypedToolCall<ToolSet>) => {
    const invalid = isInvalidToolCall(toolCall);
    if (invalid) invalidInputToolCallIds.add(toolCall.toolCallId);
    if (
      options === undefined ||
      options.excludedActionToolNames.has(toolCall.toolName) ||
      emittedActionCallIds.has(toolCall.toolCallId)
    )
      return;
    if (invalid) return emitInvalidCall(createRejectedToolCallError(toolCall), true);
    try {
      const projection = createPresentedRuntimeActionRequestFromToolCall({
        toolCall,
        tools: options.tools,
      });
      const { action } = projection;
      await flushPart(
        "text",
        action.kind === "tool-call" ? textPhaseBefore(action.toolName) : "narration",
      );
      emittedActionCallIds.add(action.callId);
      actionInputs.set(action.callId, action.input);
      await emitter.emit(
        requestCall({
          action,
          hidden: projection.hidden,
          label: projection.presentationLabel,
          owner: { runId },
        }),
      );
      options.onToolCall?.(toolCall, coordinatedPublish);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      await emitInvalidCall(createInvalidToolCallInputError(toolCall, error));
    }
  };

  try {
    try {
      const stream =
        emitter.failureSignal !== undefined
          ? interruptStreamOnFailure(fullStream, emitter.failureSignal)
          : fullStream;
      for await (const part of stream) {
        if (streamError !== undefined) continue;
        switch (part.type) {
          case "reasoning-delta":
            await flushProviders();
            await pushDelta("reasoning", part.text);
            break;
          case "text-delta":
            await flushProviders();
            await flushPart("reasoning");
            await pushDelta("text", part.text);
            break;
          case "tool-input-start": {
            const tool = options?.tools.get(part.toolName);
            if (
              options === undefined ||
              part.providerExecuted === true ||
              tool?.behavior?.handling?.kind === "provider-tool" ||
              options.excludedActionToolNames.has(part.toolName) ||
              tool?.label === false
            ) {
              streamingActionInputs.delete(part.id);
              break;
            }
            await flushProviders();
            await flushPart("text", textPhaseBefore(part.toolName));
            streamingActionInputs.set(part.id, { announced: false, toolName: part.toolName });
            break;
          }
          case "tool-input-delta": {
            const input = streamingActionInputs.get(part.id);
            if (input === undefined) break;
            await flushProviders();
            await emitter.emit(
              input.announced
                ? { data: { callId: part.id, delta: part.delta }, type: "call.input" }
                : {
                    data: {
                      callId: part.id,
                      delta: part.delta,
                      kind: announcedKind(input.toolName, options?.tools.get(input.toolName)),
                      name: input.toolName,
                    },
                    scope,
                    type: "call.input",
                  },
            );
            input.announced = true;
            break;
          }
          case "tool-input-end":
            streamingActionInputs.delete(part.id);
            break;
          case "tool-call": {
            const toolCall = part as TypedToolCall<ToolSet>;
            streamingActionInputs.delete(toolCall.toolCallId);
            if (toolCall.providerExecuted === true && !isInvalidToolCall(toolCall))
              await collectProviderToolCall(toolCall);
            else {
              await flushProviders();
              await emitToolCall(toolCall);
            }
            break;
          }
          case "tool-result": {
            const r = part as TypedToolResult<ToolSet>;
            if (r.providerExecuted !== true || r.preliminary === true) break;
            await settleProviderCall(
              {
                input: "input" in r ? r.input : undefined,
                toolCallId: r.toolCallId,
                toolName: r.toolName,
              },
              createRuntimeToolResultFromStepResult(r),
            );
            break;
          }
          case "tool-error": {
            const e = part as TypedToolError<ToolSet>;
            if (e.providerExecuted !== true) break;
            await settleProviderCall(e, createRuntimeToolResultFromToolError(e));
            break;
          }
          case "finish-step":
            finishReason = normalizeAssistantStepFinishReason(part.finishReason);
            await flushProviders();
            break;
          case "error":
            streamError = normalizeModelStreamError(part.error);
            break;
          case "abort":
            throw new DOMException(part.reason ?? "The model stream was aborted.", "AbortError");
          default:
            break;
        }
      }
    } catch (error) {
      if (options?.interruptSignal?.aborted === true) {
        const completed = (["reasoning", "text"] as const)
          .filter((kind) => parts[kind].id !== undefined && parts[kind].text.length > 0)
          .map((kind) => ({
            interrupted: true as const,
            kind,
            partId: parts[kind].id!,
            phase: "narration" as const,
            runId,
            value: parts[kind].text,
          }));
        if (completed.length > 0) await emitter.emit(completeParts(completed));
      }
      throw error;
    }

    await flushProviders();
    if (streamError !== undefined) throw streamError;
    await flushPart("reasoning");
    if (finishReason !== "content-filter") {
      await flushPart(
        "text",
        finishReason === "tool-calls" || (options?.held === true && finishReason === "stop")
          ? "narration"
          : "reply",
      );
    }
    return { invalidInputToolCallIds, trailingInlineToolResultParts };
  } finally {
    try {
      if (providerTimer !== undefined) {
        clearTimeout(providerTimer);
        providerTimer = undefined;
      }
      pendingProvider.clear();
      await providerFlush;
    } finally {
      drain = emitter.drain();
      drain.catch(() => {});
      await drain;
    }
  }
}
