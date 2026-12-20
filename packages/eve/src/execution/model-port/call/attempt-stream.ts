import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import { hasNativeAsyncContext } from "#context/container.js";
import { createLogger } from "#context/logging.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import {
  executeInlineCalls,
  NO_INLINE_CALLS,
  type InlineCallResults,
} from "#execution/tool-port/call-executor.js";
import {
  createEagerInlineCalls,
  settledEagerCallsToInterrupted,
} from "#execution/tool-port/eager-inline-calls.js";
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
import type { StepCatalog } from "#shared/step-catalog.js";

import type { streamModelAttempt } from "./attempt-helpers.js";
import { assertUsableResponse, createToolPrewarmer, emitStepActions } from "./call.js";
import {
  EmptyModelResponseError,
  isNoOutputGeneratedError,
  ModelStreamStalledError,
} from "./errors.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
import { extractGatewayCostUsd, runUsageOf } from "./usage.js";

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
): Promise<HarnessStepResult> {
  const beforeToolStart = async () => {
    await runtime.config.checkpoint?.(store.session());
  };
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
            telemetry,
            tools: catalog,
          })
        : undefined;
    try {
      const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
        publish,
        store.position(),
        toEntryStream(
          interruptStreamOnFailure(streamResult.fullStream, generation.signal),
          catalog.resolve,
          createToolPrewarmer(catalog, runtime, generation.signal),
          catalog.routes,
        ),
        {
          excludedActionToolNames: new Set(),
          finalReplyOnly: runtime.finalReplyOnly,
          held:
            runtime.finalReplyOnly &&
            (runtime.hostPorts.host.backgroundTasks?.workingTaskIds(store.session()).length ?? 0) >
              0,
          interruptSignal: generation.signal,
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
      assertUsableResponse(stepResult, responseMessages, {
        allowEmptyStop: !runtime.hasDelegatedCaller,
        hasInlineResults: trailingInlineToolResultParts.length > 0,
      });
      let notifiedInlineUsage = false;
      const notifyInlineUsage = () => {
        if (notifiedInlineUsage) return;
        notifiedInlineUsage = true;
        const earlyUsage = runUsageOf({
          costUsd: extractGatewayCostUsd(stepResult.providerMetadata),
          usage: stepResult.usage,
        });
        if (earlyUsage) onEarlyUsage(earlyUsage);
      };
      const { sequence, stepIndex, turnId } = store.position();
      let calls: InlineCallResults;
      if (stepResult.finishReason !== "stop" && stepResult.finishReason !== "tool-calls") {
        if (!eager) {
          calls = NO_INLINE_CALLS;
        } else {
          if (eager.hasStarted()) notifyInlineUsage();
          const settled = await eager.settleStarted(store.publish);
          throwIfTurnAborted(runtime.config.abortSignal);
          calls = !settled.calls.length
            ? NO_INLINE_CALLS
            : {
                approvals: [],
                continuations: [],
                parts: settled.calls.flatMap(({ outcome }) => outcome.settled.map((r) => r.part)),
                promotedTasks: [],
                signIns: settled.calls.flatMap(({ outcome }) =>
                  outcome.signIn ? [outcome.signIn] : [],
                ),
                toolResults: settled.calls.flatMap(({ outcome }) => outcome.toolResults),
                workflow: [],
              };
        }
      } else {
        if (eager?.hasStarted()) notifyInlineUsage();
        calls = await executeInlineCalls({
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
          excludedCallIds: new Set([
            ...invalidInputToolCallIds,
            ...extractToolResultCallIds(responseMessages),
          ]),
          ...(excludedTools && { excludedTools: [...excludedTools] }),
          messages,
          modelCallId: stepResult.callId,
          publish: store.publish,
          telemetry,
          toolCalls: (stepResult.toolCalls ?? []) as TypedToolCall<ToolSet>[],
          tools: catalog,
        });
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
  }
}
