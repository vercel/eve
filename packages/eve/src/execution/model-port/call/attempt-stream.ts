import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import { hasNativeAsyncContext } from "#context/container.js";
import { createLogger } from "#context/logging.js";
import { hasSteerWorkStage } from "#definitions/harness/stack.js";
import {
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import {
  executeInlineCalls,
  NO_INLINE_CALLS,
  raceAbort,
  type InlineCallResults,
} from "#execution/tool-port/call-executor.js";
import {
  createEagerInlineCalls,
  settledEagerCallsToInterrupted,
  type EagerInlineCalls,
} from "#execution/tool-port/eager-inline-calls.js";
import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#execution/tool-port/tool-call-input-errors.js";
import {
  buildToolScheduleContext,
  hasLengthAdmissionHook,
  hasToolScheduleHook,
  resolveAdmittedLengthCalls,
  resolveSingleToolCallDirective,
  resolveToolCallSchedule,
} from "#execution/tool-port/tool-scheduling.js";
import { toEntryStep, toEntryStream } from "#harness/execute-call.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { interruptedAttemptNote } from "#harness/interrupted-attempt.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import {
  findSessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import {
  StepToolProvenanceKey,
  type StepProviderToolResultPart,
} from "#execution/tool-port/step-provenance.js";
import type { HarnessModelSnapshot } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import type { streamModelAttempt } from "./attempt-helpers.js";
import { assertUsableResponse, createToolPrewarmer, emitStepActions } from "./call.js";
import {
  EmptyModelResponseError,
  isNoOutputGeneratedError,
  ModelStreamStalledError,
} from "./errors.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
import {
  extractGatewayMarketCostUsd,
  extractProviderCostUsd,
  runUsageOf,
} from "./usage.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

export async function executeAttemptStream(
  runtime: StepRuntime,
  store: SessionStore,
  generation: GenerationSteering,
  approvalMemory: ApprovalMemory | undefined,
  catalog: StepCatalog,
  messages: ModelMessage[],
  excludedTools: ReadonlySet<string> | undefined,
  telemetry:
    | NonNullable<
        ReturnType<NonNullable<StepRuntime["instrumentation"]>["prepareAttempt"]>
      >["telemetry"]
    | undefined,
  modelCallId: () => string | undefined,
  createStream: () => ReturnType<typeof streamModelAttempt>,
  onAcceptedOutput: () => void,
  onEarlyUsage: (usage: Usage) => void,
  onStepSettled: () => void,
  onRetryBlocked: (error: unknown) => void,
  onInterruptedNote: (note: HarnessModelMessage) => void,
  modelSnapshot?: HarnessModelSnapshot,
  unfoldedMessages: readonly ModelMessage[] = messages,
): Promise<HarnessStepResult> {
  const beforeToolStart = async () => {
    await runtime.config.checkpoint?.(store.session());
  };
  const hasScheduleHook = hasToolScheduleHook(runtime.config.harness);
  const previousProvenance = runtime.ctx.get(StepToolProvenanceKey);
  const providerToolResults: StepProviderToolResultPart[] = [];
  const seenProviderResultIds = new Set<string>();
  const appendProviderToolResult = (part: StepProviderToolResultPart): void => {
    if (seenProviderResultIds.has(part.toolCallId)) return;
    seenProviderResultIds.add(part.toolCallId);
    providerToolResults.push(part);
  };
  runtime.ctx.setVirtualContext(StepToolProvenanceKey, {
    providerToolResults,
    unfoldedMessages,
  });
  try {
    const streamResult = createStream();
    let attemptAbandoned = false;
    const publish: typeof store.publish = async (publication, published) => {
      if (attemptAbandoned) return;
      onAcceptedOutput();
      await store.publish(publication, published);
    };
    const eager =
      runtime.config.eagerToolExecution === true && hasNativeAsyncContext
        ? createEagerInlineCalls({
            abortSignal: generation.signal,
            approvalMemory,
            beforeExecute: () => generation.protectToolExecution(),
            beforeToolStart,
            ctx: runtime.ctx,
            messages,
            modelCallId,
            ...(hasScheduleHook && {
              scheduleCall: (call) =>
                resolveSingleToolCallDirective(
                  runtime.config.harness,
                  buildToolScheduleContext(store, modelSnapshot),
                  call,
                ),
            }),
            telemetry,
            tools: catalog,
          })
        : undefined;
    try {
      const prewarmTool = createToolPrewarmer(catalog, runtime, generation.signal);
      const startedToolNames = new Set<string>();
      const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
        publish,
        store.position(),
        toEntryStream(
          interruptStreamOnFailure(streamResult.fullStream, generation.signal),
          catalog.resolve,
          (toolName) => {
            startedToolNames.add(toolName);
            prewarmTool(toolName);
          },
          catalog.routes,
        ),
        {
          excludedActionToolNames: new Set(),
          finalReplyOnly: runtime.finalReplyOnly,
          held: runtime.finalReplyOnly && workingTaskIdsOf(runtime, store).length > 0,
          interruptSignal: generation.signal,
          onProviderToolResult: (result) => {
            appendProviderToolResult({
              output:
                typeof result.output === "string"
                  ? { type: "text", value: result.output }
                  : { type: "json", value: (result.output ?? null) as JsonValue },
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              type: "tool-result",
            });
          },
          ...(eager && { onToolCall: (c, p) => eager.observe(c, p) }),
          sessionCall: (callId) => store.view().projection.view.calls[callId],
          tools: catalog,
        },
      );
      throwIfTurnAborted(runtime.config.abortSignal);
      generation.check();
      const [stepResult, responseMessages] = toEntryStep(
        ...(await Promise.all([streamResult.finalStep, streamResult.responseMessages])),
        catalog.resolve,
      );
      for (const message of responseMessages) {
        if (
          (message.role !== "assistant" && message.role !== "tool") ||
          !Array.isArray(message.content)
        ) {
          continue;
        }
        for (const part of message.content) {
          if (part.type === "tool-result") {
            appendProviderToolResult(part);
          }
        }
      }
      assertUsableResponse(stepResult, responseMessages, {
        allowEmptyStop: !runtime.hasDelegatedCaller,
        hasInlineResults: trailingInlineToolResultParts.length > 0,
        ...(stepResult.finishReason === "length" &&
          startedToolNames.size > 0 && { truncatedToolNames: [...startedToolNames] }),
      });
      let notifiedInlineUsage = false;
      const notifyInlineUsage = () => {
        if (notifiedInlineUsage) return;
        notifiedInlineUsage = true;
        const earlyUsage = runUsageOf({
          costUsd: extractProviderCostUsd(stepResult.providerMetadata),
          marketCostUsd: extractGatewayMarketCostUsd(stepResult.providerMetadata),
          usage: stepResult.usage,
        });
        if (earlyUsage) onEarlyUsage(earlyUsage);
      };
      const { sequence, stepIndex, turnId } = store.position();
      const excludedCallIds = new Set([
        ...invalidInputToolCallIds,
        ...extractToolResultCallIds(responseMessages),
      ]);
      const isSchedulable = (call: TypedToolCall<ToolSet>) =>
        call.providerExecuted !== true &&
        !isInvalidToolCall(call) &&
        !excludedCallIds.has(call.toolCallId) &&
        catalog.get(call.toolName) !== undefined;
      const toScheduled = (call: TypedToolCall<ToolSet>) => ({
        input: call.input,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      });
      const stepToolCalls = (stepResult.toolCalls ?? []) as TypedToolCall<ToolSet>[];
      const runInlineBatch = async (
        batchToolCalls: readonly TypedToolCall<ToolSet>[],
      ): Promise<InlineCallResults> => {
        const schedule = hasScheduleHook
          ? await raceAbort(
              resolveToolCallSchedule(
                runtime.config.harness,
                buildToolScheduleContext(store, modelSnapshot),
                batchToolCalls.filter(isSchedulable).map(toScheduled),
              ),
              generation.signal,
            )
          : undefined;
        return await executeInlineCalls({
          abortSignal: generation.signal,
          approvalMemory,
          beforeExecute: () => {
            generation.protectToolExecution();
            notifyInlineUsage();
          },
          beforeToolStart,
          continuations: runtime.config.continuations,
          ctx: runtime.ctx,
          ...(eager && { eager }),
          event: { sequence, stepIndex, turnId },
          excludedCallIds,
          ...(excludedTools && { excludedTools: [...excludedTools] }),
          messages,
          modelCallId: stepResult.callId,
          publish: store.publish,
          ...(schedule && { schedule }),
          telemetry,
          toolCalls: batchToolCalls,
          tools: catalog,
          view: () => store.view(),
          ...(hasSteerWorkStage(runtime.config.harness) &&
            runtime.config.steeringSignal !== undefined && {
              yieldSignal: runtime.config.steeringSignal,
            }),
        });
      };
      const mergeSettledEager = (
        base: InlineCallResults,
        settled: Awaited<ReturnType<EagerInlineCalls["settleStarted"]>>,
      ): InlineCallResults =>
        !settled.calls.length
          ? base
          : {
              ...base,
              parts: [
                ...base.parts,
                ...settled.calls.flatMap(({ outcome }) => outcome.settled.map((r) => r.part)),
              ],
              signIns: [
                ...base.signIns,
                ...settled.calls.flatMap(({ outcome }) => (outcome.signIn ? [outcome.signIn] : [])),
              ],
              toolResults: [
                ...base.toolResults,
                ...settled.calls.flatMap(({ outcome }) => outcome.toolResults),
              ],
            };
      let calls: InlineCallResults | undefined;
      if (stepResult.finishReason !== "stop" && stepResult.finishReason !== "tool-calls") {
        if (
          stepResult.finishReason === "length" &&
          hasLengthAdmissionHook(runtime.config.harness)
        ) {
          const completeLengthCalls = stepToolCalls.filter(
            (call) =>
              isSchedulable(call) && getInvalidToolCallInputError({ toolCall: call }) === undefined,
          );
          if (completeLengthCalls.length > 0) {
            eager?.closeGate();
            const admittedIds = await raceAbort(
              resolveAdmittedLengthCalls(
                runtime.config.harness,
                buildToolScheduleContext(store, modelSnapshot),
                completeLengthCalls.map(toScheduled),
              ),
              generation.signal,
            );
            if (admittedIds.size > 0) {
              const admittedCalls = completeLengthCalls.filter((call) =>
                admittedIds.has(call.toolCallId),
              );
              eager?.rejectUnadmitted(admittedIds);
              if (eager?.hasStarted()) notifyInlineUsage();
              calls = await runInlineBatch(admittedCalls);
              if (eager) {
                const remainingSettled = await eager.settleStarted(store.publish);
                throwIfTurnAborted(runtime.config.abortSignal);
                calls = mergeSettledEager(calls, remainingSettled);
              }
            }
          }
        }
        if (calls === undefined) {
          if (!eager) {
            calls = NO_INLINE_CALLS;
          } else {
            if (eager.hasStarted()) notifyInlineUsage();
            const settled = await eager.settleStarted(store.publish);
            throwIfTurnAborted(runtime.config.abortSignal);
            calls = mergeSettledEager(NO_INLINE_CALLS, settled);
          }
        }
      } else {
        if (eager?.hasStarted()) notifyInlineUsage();
        calls = await runInlineBatch(stepToolCalls);
        if (eager) {
          throwIfSessionStreamDead(
            await eager.abort(new Error("Eager call omitted from step result.")),
          );
        }
      }
      throwIfTurnAborted(runtime.config.abortSignal);
      const handled = new Set([
        ...invalidInputToolCallIds,
        ...calls.parts.map((p) => p.toolCallId),
        ...calls.signIns.map((s) => s.callId),
        ...calls.approvals.map((a) => a.call.callId),
        ...calls.continuations.map((c) => c.callId),
      ]);
      const notRun = answerSkippedToolCalls(stepResult, catalog, handled);
      onStepSettled();
      await emitStepActions(store.publish, store.position(), stepResult, notRun);
      const step = withCallResults({
        answers: [...trailingInlineToolResultParts, ...notRun],
        calls,
        responseMessages,
        stepResult,
      });
      return excludedTools ? { ...step, excludedTools: [...excludedTools] } : step;
    } catch (error) {
      if (!eager) throw error;
      const abandonEager = async (reason: unknown) => {
        attemptAbandoned = true;
        const eagerStreamError = await eager.abort(reason);
        throwIfSessionStreamDead(reason);
        throwIfSessionStreamDead(eagerStreamError);
      };
      if (
        findSessionStreamWriteError(error) !== undefined ||
        runtime.config.abortSignal?.aborted === true ||
        !eager.hasStarted()
      ) {
        await abandonEager(error);
        throw error;
      }
      const logFields = { sessionId: store.session().sessionId, turnId: store.position().turnId };
      let settled: Awaited<ReturnType<typeof eager.settleStarted>>;
      try {
        settled = await eager.settleStarted(store.publish);
        attemptAbandoned = true;
      } catch (settleError) {
        onRetryBlocked(error);
        log.warn("suppressing model retry after eager settlement failure", logFields);
        await abandonEager(settleError);
        throwIfTurnAborted(runtime.config.abortSignal);
        throw error;
      }
      if (settled.hasSignIn) {
        onRetryBlocked(error);
        log.warn("suppressing model retry after eager authorization signal", logFields);
      }
      const note = interruptedAttemptNote(settledEagerCallsToInterrupted(settled.calls));
      if (note) onInterruptedNote(note);
      throw error;
    }
  } catch (error) {
    throwIfSessionStreamDead(error);
    generation.check();
    if (
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError") &&
      !generation.signal.aborted
    ) {
      throw new ModelStreamStalledError({ cause: error });
    }
    if (isNoOutputGeneratedError(error)) throw new EmptyModelResponseError({ cause: error });
    throw error;
  } finally {
    if (previousProvenance !== undefined) {
      runtime.ctx.setVirtualContext(StepToolProvenanceKey, previousProvenance);
    } else {
      runtime.ctx.delete(StepToolProvenanceKey);
    }
  }
}
