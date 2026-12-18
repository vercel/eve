import type { ApprovalMemory } from "#approval/evaluation.js";
import type { AlsContext } from "#context/container.js";
import type { ModelMessage, TelemetryOptions, ToolSet, TypedToolCall } from "ai";

import {
  type CallOutcome,
  raceAbort,
  runClearedToolCall,
  settleFailedCall,
} from "./call-executor.js";
import { cancelPromotedTasks, type HarnessToolDefinition } from "#harness/execute-tool.js";
import type { InterruptedCall } from "#harness/interrupted-attempt.js";
import type { JsonValue } from "#shared/json.js";
import {
  findSessionStreamWriteError,
  type SessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import { isInvalidToolCall } from "./tool-call-input-errors.js";
import {
  decideApproval,
  type GateDecision,
  isRunnableTool,
  type RunnableTool,
} from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HandleEventFn, HarnessToolLookup, PromotedTaskCall } from "#harness/types.js";
import type {
  ScheduledToolCallInput,
  ToolCallScheduleDirective,
} from "#shared/harness-definition.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { createLockQueue } from "./tool-scheduling.js";

export type EagerCallResolution =
  | { readonly kind: "executed"; readonly outcome: CallOutcome }
  | { readonly kind: "decided"; readonly decision: GateDecision }
  | { readonly kind: "deferred" }
  | { readonly kind: "aborted" }
  | { readonly kind: "error"; readonly error: unknown };

export interface EagerInlineCallEntry {
  readonly call: TypedToolCall<ToolSet>;
  readonly promise: Promise<EagerCallResolution>;
  readonly started: boolean;
}

export interface SettledEagerCall {
  readonly call: TypedToolCall<ToolSet>;
  readonly outcome: CallOutcome;
}

export interface SettledEagerWork {
  readonly calls: readonly SettledEagerCall[];
  readonly hasSignIn: boolean;
}

export function settledEagerCallsToInterrupted(
  calls: readonly SettledEagerCall[],
): Map<string, InterruptedCall> {
  const interrupted = new Map<string, InterruptedCall>();
  for (const { call, outcome } of calls) {
    const outputType = outcome.settled.at(-1)?.part.output.type;
    const failed = outputType === "error-text" || outputType === "error-json";
    interrupted.set(call.toolCallId, {
      ...(call.input !== undefined && { input: call.input as JsonValue }),
      name: call.toolName,
      outcome: failed ? "failed" : "completed",
      started: true,
    });
  }
  return interrupted;
}

export interface EagerInlineCalls {
  readonly lockQueue?: ReturnType<typeof createLockQueue>;
  has(callId: string): boolean;
  observe(toolCall: TypedToolCall<ToolSet>, streamPublish: HandleEventFn): void;
  take(callId: string): EagerInlineCallEntry | undefined;
  hasStarted(): boolean;
  rejectUnadmitted(admittedIds: ReadonlySet<string>): void;
  settleStarted(fallbackPublish: HandleEventFn): Promise<SettledEagerWork>;
  abort(reason: unknown): Promise<SessionStreamWriteError | undefined>;
}

function isEagerEligible(
  definition: HarnessToolDefinition | undefined,
): definition is RunnableTool {
  return (
    isRunnableTool(definition) &&
    (definition.endsTurn === undefined || definition.endsTurn === false)
  );
}

function collectPromoted(
  results: readonly PromiseSettledResult<EagerCallResolution>[],
): PromotedTaskCall[] {
  const promoted: PromotedTaskCall[] = [];
  for (const result of results) {
    if (
      result.status === "fulfilled" &&
      result.value.kind === "executed" &&
      result.value.outcome.promoted !== undefined
    ) {
      promoted.push(result.value.outcome.promoted);
    }
  }
  return promoted;
}

export function createEagerInlineCalls(input: {
  readonly abortSignal: AbortSignal | undefined;
  readonly approvalMemory?: ApprovalMemory;
  readonly beforeExecute: () => void;
  readonly beforeToolStart?: () => Promise<void>;
  readonly ctx: AlsContext;
  readonly messages: readonly ModelMessage[];
  readonly modelCallId: () => string | undefined;
  readonly scheduleCall?: (
    calls: readonly ScheduledToolCallInput[],
  ) =>
    | ReadonlyMap<string, ToolCallScheduleDirective>
    | undefined
    | Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined>;
  readonly telemetry?: TelemetryOptions;
  readonly tools: HarnessToolLookup;
}): EagerInlineCalls {
  const entries = new Map<string, EagerInlineCallEntry>();
  const entryAborts = new Map<string, AbortController>();
  const entryLocks = new Map<string, string>();
  const observedCalls: ScheduledToolCallInput[] = [];
  const deferredLocks = new Set<string>();
  const lockQueue = input.scheduleCall !== undefined ? createLockQueue() : undefined;
  let scheduleTail: Promise<void> = Promise.resolve();
  const attemptAbort = new AbortController();
  const gateAbort = new AbortController();
  const executionSignal =
    input.abortSignal === undefined
      ? attemptAbort.signal
      : AbortSignal.any([input.abortSignal, attemptAbort.signal]);
  const gateSignal = AbortSignal.any([executionSignal, gateAbort.signal]);
  let abandoned = false;
  let admittedSet: ReadonlySet<string> | undefined;
  let deadStreamError: SessionStreamWriteError | undefined;

  const isGateClosed = (toolCallId?: string) => {
    if (deadStreamError !== undefined) throw deadStreamError;
    return (
      gateSignal.aborted ||
      abandoned ||
      (admittedSet !== undefined && toolCallId !== undefined && !admittedSet.has(toolCallId))
    );
  };

  const markStreamDead = (error: unknown): void => {
    const dead = findSessionStreamWriteError(error);
    if (dead === undefined) return;
    deadStreamError ??= dead;
    abandoned = true;
    if (!gateAbort.signal.aborted) gateAbort.abort(dead);
    if (!attemptAbort.signal.aborted) attemptAbort.abort(dead);
  };

  return {
    ...(lockQueue !== undefined && { lockQueue }),
    has: (callId) => entries.has(callId),
    observe(toolCall, streamPublish) {
      if (abandoned || gateSignal.aborted) return;
      if (toolCall.providerExecuted === true || isInvalidToolCall(toolCall)) return;
      if (entries.has(toolCall.toolCallId)) return;
      const definition = input.tools.get(toolCall.toolName);
      if (!isEagerEligible(definition)) return;

      const callInput: ScheduledToolCallInput = {
        input: toolCall.input,
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
      };
      observedCalls.push(callInput);
      const callsSnapshot = [...observedCalls];
      let syncDirectives: ReadonlyMap<string, ToolCallScheduleDirective> | undefined;
      let asyncDirectives:
        | Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined>
        | undefined;
      if (input.scheduleCall !== undefined) {
        try {
          const rawDirective = input.scheduleCall(callsSnapshot);
          if (
            typeof rawDirective === "object" &&
            rawDirective !== null &&
            "then" in rawDirective &&
            typeof rawDirective.then === "function"
          ) {
            asyncDirectives = rawDirective;
            asyncDirectives.catch(() => {});
          } else {
            syncDirectives = rawDirective as
              | ReadonlyMap<string, ToolCallScheduleDirective>
              | undefined;
            const syncDirective = syncDirectives?.get(toolCall.toolCallId);
            const lock = syncDirective?.lock;
            if (
              syncDirective?.eager === false ||
              (lock !== undefined && lock !== "" && deferredLocks.has(lock))
            ) {
              if (lock !== undefined && lock !== "") deferredLocks.add(lock);
              return;
            }
          }
        } catch {
          return;
        }
      }

      const guardedPublish: HandleEventFn = async (publication, publishedMessages) => {
        if (deadStreamError !== undefined) throw deadStreamError;
        if (abandoned) return;
        try {
          await streamPublish(publication, publishedMessages);
        } catch (error) {
          markStreamDead(error);
          throw error;
        }
      };

      const entryAbort = new AbortController();
      entryAborts.set(toolCall.toolCallId, entryAbort);
      const entryGateSignal = AbortSignal.any([gateSignal, entryAbort.signal]);
      const state = { started: false };
      const executeObserved = async (): Promise<EagerCallResolution> => {
        if (isGateClosed(toolCall.toolCallId) || entryGateSignal.aborted) {
          return { kind: "aborted" };
        }
        const toolDirectory =
          "directory" in input.tools ? (input.tools as StepCatalog).directory : undefined;
        const decision = await raceAbort(
          decideApproval(definition, {
            abortSignal: entryGateSignal,
            approvalMemory: input.approvalMemory,
            callId: toolCall.toolCallId,
            input: toolCall.input,
            toolDirectory,
          }),
          entryGateSignal,
        );
        if (isGateClosed(toolCall.toolCallId) || entryGateSignal.aborted) {
          return { kind: "aborted" };
        }
        if (decision.awaitsPerson === true || decision.denied) {
          return { kind: "decided", decision };
        }
        if (decision.clearance === undefined) {
          throw new Error(`Call "${toolCall.toolCallId}" has no clearance to run.`);
        }
        const outcome = await runClearedToolCall(
          { callId: toolCall.toolCallId, input: toolCall.input, toolName: toolCall.toolName },
          {
            abortSignal: executionSignal,
            allowTaskPromotion: true,
            beforeExecute: input.beforeExecute,
            beforeToolStart: input.beforeToolStart,
            ctx: input.ctx,
            definition,
            messages: input.messages,
            modelCallId: input.modelCallId(),
            onStarted: () => {
              state.started = true;
            },
            publish: guardedPublish,
            telemetry: input.telemetry,
            ...("directory" in input.tools && {
              toolDirectory: (input.tools as StepCatalog).directory,
            }),
          },
          "evaluate",
          decision.clearance!,
        );
        if (deadStreamError !== undefined) throw deadStreamError;
        if (!state.started && (executionSignal.aborted || abandoned)) {
          return { kind: "aborted" };
        }
        return { kind: "executed", outcome };
      };
      const priorSchedule = scheduleTail;
      const releaseSchedule = Promise.withResolvers<void>();
      scheduleTail = releaseSchedule.promise;
      const promise = (async (): Promise<EagerCallResolution> => {
        let queued: Promise<EagerCallResolution> | undefined;
        try {
          try {
            await priorSchedule;
            const directives =
              asyncDirectives !== undefined
                ? await raceAbort(asyncDirectives, entryGateSignal)
                : syncDirectives;
            if (isGateClosed(toolCall.toolCallId) || entryGateSignal.aborted) {
              return { kind: "aborted" };
            }
            const directive = directives?.get(toolCall.toolCallId);
            const lock = directive?.lock;
            const defer = directive?.eager === false;
            if (defer || (lock !== undefined && lock !== "" && deferredLocks.has(lock))) {
              if (lock !== undefined && lock !== "") deferredLocks.add(lock);
              return { kind: "deferred" };
            }
            const priorUnlocked: Promise<EagerCallResolution>[] = [];
            if (lock !== undefined && lock !== "" && directives !== undefined) {
              for (const [otherId, otherDirective] of directives) {
                if (otherId === toolCall.toolCallId || otherDirective.lock !== lock) continue;
                if (entryLocks.get(otherId) === lock) continue;
                const otherEntry = entries.get(otherId);
                if (otherEntry !== undefined) priorUnlocked.push(otherEntry.promise);
              }
            }
            const runWithPrior = async (): Promise<EagerCallResolution> => {
              if (priorUnlocked.length > 0) await Promise.allSettled(priorUnlocked);
              return await executeObserved();
            };
            if (lock !== undefined && lock !== "") entryLocks.set(toolCall.toolCallId, lock);
            queued =
              lockQueue !== undefined && lock !== undefined && lock !== ""
                ? lockQueue.run(lock, runWithPrior)
                : runWithPrior();
          } finally {
            releaseSchedule.resolve();
          }
          return await queued;
        } catch (error) {
          markStreamDead(error);
          throwIfSessionStreamDead(error);
          if (deadStreamError !== undefined) throw deadStreamError;
          if ((state.started ? executionSignal.aborted : entryGateSignal.aborted) || abandoned) {
            return { kind: "aborted" };
          }
          return { kind: "error", error };
        }
      })();
      promise.catch(() => {});
      entries.set(toolCall.toolCallId, {
        call: toolCall,
        promise,
        get started() {
          return state.started;
        },
      });
    },

    take(callId) {
      const entry = entries.get(callId);
      if (entry !== undefined) entries.delete(callId);
      return entry;
    },

    hasStarted() {
      for (const entry of entries.values()) {
        if (entry.started) return true;
      }
      return false;
    },

    rejectUnadmitted(admittedIds) {
      admittedSet = admittedIds;
      for (const [id, controller] of entryAborts) {
        if (!admittedIds.has(id) && !controller.signal.aborted) {
          controller.abort(new Error("Tool call was not admitted for length truncation."));
        }
      }
    },
    async settleStarted(fallbackPublish) {
      if (!gateAbort.signal.aborted) gateAbort.abort(new Error("Model stream stopped."));
      const remaining = [...entries.values()];
      entries.clear();
      if (remaining.length === 0) {
        return { calls: [], hasSignIn: false };
      }
      const settled = await Promise.allSettled(remaining.map((entry) => entry.promise));
      const promoted = collectPromoted(settled);
      if (promoted.length > 0) await cancelPromotedTasks(promoted);
      const calls: SettledEagerCall[] = [];
      let hasSignIn = false;
      for (let i = 0; i < remaining.length; i++) {
        const entry = remaining[i]!;
        const result = settled[i]!;
        const failure =
          result.status === "rejected"
            ? result.reason
            : result.value.kind === "error"
              ? result.value.error
              : undefined;
        if (failure !== undefined) {
          throwIfSessionStreamDead(failure);
          throwIfTurnAborted(input.abortSignal);
          if (!entry.started) continue;
          calls.push({
            call: entry.call,
            outcome: await settleFailedCall(
              { callId: entry.call.toolCallId, toolName: entry.call.toolName },
              failure,
              fallbackPublish,
            ),
          });
          continue;
        }
        const resolution = (result as PromiseFulfilledResult<EagerCallResolution>).value;
        if (resolution.kind === "executed") {
          if (resolution.outcome.promoted !== undefined) {
            calls.push({
              call: entry.call,
              outcome: await settleFailedCall(
                { callId: entry.call.toolCallId, toolName: entry.call.toolName },
                "The background task was cancelled because the model response ended early.",
                fallbackPublish,
              ),
            });
            continue;
          }
          if (resolution.outcome.signIn !== undefined) hasSignIn = true;
          calls.push({ call: entry.call, outcome: resolution.outcome });
        }
      }
      return { calls, hasSignIn };
    },

    async abort(reason) {
      abandoned = true;
      const remaining = [...entries.values()];
      entries.clear();
      if (remaining.length === 0) return deadStreamError;
      if (!gateAbort.signal.aborted) gateAbort.abort(reason);
      if (!attemptAbort.signal.aborted) attemptAbort.abort(reason);
      const settled = await Promise.allSettled(remaining.map((entry) => entry.promise));
      const promoted = collectPromoted(settled);
      let streamError = deadStreamError;
      for (const result of settled) {
        if (result.status === "rejected") {
          streamError ??= findSessionStreamWriteError(result.reason);
        }
      }
      if (promoted.length > 0) await cancelPromotedTasks(promoted);
      return streamError;
    },
  };
}
