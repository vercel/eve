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
  closeGate(): void;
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
  const runningPromises = new Map<string, Promise<EagerCallResolution>>();
  const entryAborts = new Map<string, AbortController>();
  const entryLocks = new Map<string, string>();
  const observedCalls: ScheduledToolCallInput[] = [];
  const deferredLocks = new Set<string>();
  const deferredCallIds = new Set<string>();
  const markDeferred = (id: string, lock?: string): { readonly kind: "deferred" } => {
    if (lock) deferredLocks.add(lock);
    deferredCallIds.add(id);
    return { kind: "deferred" };
  };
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
  let gateHold: PromiseWithResolvers<void> | undefined;
  const abortGate = (reason?: unknown) => {
    if (!gateAbort.signal.aborted) gateAbort.abort(reason);
  };
  const releaseHold = () => {
    gateHold?.resolve();
    gateHold = undefined;
  };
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
    abortGate(dead);
    if (!attemptAbort.signal.aborted) attemptAbort.abort(dead);
  };

  return {
    ...(lockQueue && { lockQueue }),
    has: (callId) => entries.has(callId),
    observe(toolCall, streamPublish) {
      if (
        abandoned ||
        gateSignal.aborted ||
        toolCall.providerExecuted ||
        isInvalidToolCall(toolCall)
      )
        return;
      const callId = toolCall.toolCallId;
      if (entries.has(callId) || deferredCallIds.has(callId)) return;
      observedCalls.push({
        input: toolCall.input,
        toolCallId: callId,
        toolName: toolCall.toolName,
      });
      const definition = input.tools.get(toolCall.toolName);
      if (!isEagerEligible(definition)) {
        deferredCallIds.add(callId);
        return;
      }
      const callsSnapshot = [...observedCalls];
      let syncDirectives: ReadonlyMap<string, ToolCallScheduleDirective> | undefined;
      let asyncDirectives:
        | Promise<ReadonlyMap<string, ToolCallScheduleDirective> | undefined>
        | undefined;
      if (input.scheduleCall) {
        try {
          const raw = input.scheduleCall(callsSnapshot);
          if (raw && typeof raw === "object" && "then" in raw && typeof raw.then === "function") {
            asyncDirectives = raw;
            raw.catch(() => {});
          } else {
            syncDirectives = raw as ReadonlyMap<string, ToolCallScheduleDirective> | undefined;
            const d = syncDirectives?.get(callId);
            if (d?.eager === false || (d?.lock && deferredLocks.has(d.lock))) {
              markDeferred(callId, d.lock);
              return;
            }
          }
        } catch {
          markDeferred(callId);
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
      const messagesSnapshot = [...input.messages];
      entryAborts.set(callId, entryAbort);
      const entryGateSignal = AbortSignal.any([gateSignal, entryAbort.signal]);
      const isEntryAborted = () => isGateClosed(callId) || entryGateSignal.aborted;
      const toolDirectory =
        "directory" in input.tools ? (input.tools as StepCatalog).directory : undefined;
      const state = { started: false };
      const executeObserved = async (): Promise<EagerCallResolution> => {
        if (gateHold !== undefined) await gateHold.promise;
        if (isEntryAborted()) return { kind: "aborted" };
        const decision = await raceAbort(
          decideApproval(definition, {
            abortSignal: entryGateSignal,
            approvalMemory: input.approvalMemory,
            callId,
            input: toolCall.input,
            toolDirectory,
          }),
          entryGateSignal,
        );
        if (gateHold !== undefined) await gateHold.promise;
        if (isEntryAborted()) return { kind: "aborted" };
        if (decision.awaitsPerson === true || decision.denied) {
          return { kind: "decided", decision };
        }
        if (decision.clearance === undefined) {
          throw new Error(`Call "${callId}" has no clearance.`);
        }
        const outcome = await runClearedToolCall(
          { callId, input: toolCall.input, toolName: toolCall.toolName },
          {
            abortSignal: executionSignal,
            allowTaskPromotion: true,
            beforeExecute: input.beforeExecute,
            beforeToolStart: input.beforeToolStart,
            ctx: input.ctx,
            definition,
            messages: messagesSnapshot,
            modelCallId: input.modelCallId(),
            onStarted: () => {
              state.started = true;
            },
            publish: guardedPublish,
            telemetry: input.telemetry,
            ...(toolDirectory !== undefined && { toolDirectory }),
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
            let directives: ReadonlyMap<string, ToolCallScheduleDirective> | undefined;
            if (asyncDirectives !== undefined) {
              try {
                directives = await raceAbort(asyncDirectives, entryGateSignal);
              } catch {
                if (isEntryAborted()) return { kind: "aborted" };
                return markDeferred(callId);
              }
            } else {
              directives = syncDirectives;
            }
            if (isEntryAborted()) return { kind: "aborted" };
            const directive = directives?.get(callId);
            const lock = directive?.lock;
            const defer = directive?.eager === false;
            if (defer || (lock && deferredLocks.has(lock))) {
              return markDeferred(callId, lock);
            }
            const priorUnlocked: Promise<EagerCallResolution>[] = [];
            if (lock && directives !== undefined) {
              for (const [otherId, otherDirective] of directives) {
                if (otherId === callId || otherDirective.lock !== lock) continue;
                if (deferredCallIds.has(otherId)) return markDeferred(callId, lock);
                if (entryLocks.get(otherId) === lock) continue;
                const otherPromise = runningPromises.get(otherId);
                if (otherPromise !== undefined) priorUnlocked.push(otherPromise);
              }
            }
            const runWithPrior = async (): Promise<EagerCallResolution> => {
              if (priorUnlocked.length > 0) await Promise.allSettled(priorUnlocked);
              return await executeObserved();
            };
            if (lock) entryLocks.set(callId, lock);
            queued = lockQueue && lock ? lockQueue.run(lock, runWithPrior) : runWithPrior();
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
      runningPromises.set(callId, promise);
      const cleanupRunning = () => {
        if (runningPromises.get(callId) === promise) runningPromises.delete(callId);
      };
      promise.then(cleanupRunning, cleanupRunning);
      entries.set(callId, {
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

    closeGate() {
      gateHold ??= Promise.withResolvers<void>();
    },

    hasStarted: () => [...entries.values()].some((e) => e.started),

    rejectUnadmitted(admittedIds) {
      admittedSet = admittedIds;
      for (const [id, controller] of entryAborts) {
        if (!admittedIds.has(id) && !controller.signal.aborted) controller.abort();
      }
      releaseHold();
    },
    async settleStarted(fallbackPublish) {
      abortGate();
      releaseHold();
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
      const fail = (entry: EagerInlineCallEntry, err: unknown) =>
        settleFailedCall(
          { callId: entry.call.toolCallId, toolName: entry.call.toolName },
          err,
          fallbackPublish,
        );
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
          calls.push({ call: entry.call, outcome: await fail(entry, failure) });
          continue;
        }
        const resolution = (result as PromiseFulfilledResult<EagerCallResolution>).value;
        if (resolution.kind === "executed") {
          if (resolution.outcome.promoted !== undefined) {
            calls.push({
              call: entry.call,
              outcome: await fail(
                entry,
                "The background task was cancelled because the model response ended early.",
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
      releaseHold();
      const remaining = [...entries.values()];
      entries.clear();
      if (remaining.length === 0) return deadStreamError;
      abortGate(reason);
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
