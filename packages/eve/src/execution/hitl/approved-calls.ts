import type { ApprovalMemory } from "#approval/evaluation.js";
import type { ModelMessage, TelemetryOptions } from "ai";

import type { SessionAuthContext } from "#shared/session-types.js";

import type { AlsContext } from "#context/container.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { LockQueue } from "#execution/tool-port/tool-scheduling.js";
import type { ToolCallScheduleDirective } from "#shared/harness-definition.js";
import {
  executeCalls,
  type CallBatch,
  type CallResult,
  type ToolSignIn,
} from "#execution/tool-port/call-executor.js";
import type { HandleEventFn, HarnessToolLookup } from "#harness/types.js";
import { isConnectionAuthorizationFailedError } from "#shared/authorization-errors.js";
import { callSignInsSettledCommit } from "#harness/session-machine/transitions.js";
import type {
  ApprovalAsk,
  ApprovedCall,
  SessionView,
  StepCoordinates,
} from "#harness/session-machine/view.js";
import { toErrorMessage } from "#shared/errors.js";
import { definedFields } from "#shared/objects.js";
import type { AuthorizationChallenge, SignInCompleted } from "#harness/authorization.js";
import { signInAttemptKey } from "#harness/hitl/sign-ins.js";
import type { PromotedTaskCall } from "#harness/types.js";

export { APPROVED_CALL_INTERRUPTED_MESSAGE } from "#execution/tool-port/call-executor.js";

export interface SignInReports {
  readonly report: (call: ApprovedCall, failure?: Error | string) => Promise<void>;
  readonly completed: (calls: readonly ApprovedCall[]) => SignInCompleted;
}

export function signInReports(input: {
  readonly publish: HandleEventFn;
  readonly view: () => Pick<SessionView, "projection">;
}): SignInReports {
  const reported = new Map<string, Promise<void>>();
  const settle = async (
    call: ApprovedCall,
    challenge: AuthorizationChallenge,
    failure: Error | string | undefined,
  ): Promise<void> => {
    const refused = isConnectionAuthorizationFailedError(failure) ? failure : undefined;
    const commit = callSignInsSettledCommit(
      input.view(),
      { ...call, signIns: [challenge] },
      failure === undefined
        ? undefined
        : {
            reason:
              refused === undefined ? toErrorMessage(failure) : (refused.reason ?? refused.message),
            ...(refused !== undefined && { retryable: refused.retryable }),
          },
    );
    if (commit !== undefined) await input.publish(commit);
  };
  const reportOne = (
    call: ApprovedCall,
    challenge: AuthorizationChallenge,
    failure: Error | string | undefined,
  ): Promise<void> => {
    const key = signInAttemptKey(challenge);
    let pending = reported.get(key);
    if (pending === undefined) {
      pending = settle(call, challenge, failure);
      reported.set(key, pending);
    }
    return pending;
  };
  return {
    report: async (call, failure) => {
      await Promise.all(
        (call.signIns ?? []).map((challenge) => reportOne(call, challenge, failure)),
      );
    },
    completed: (calls) => async (result, failure) => {
      if (result.attemptId === undefined) return;
      for (const call of calls) {
        const challenge = call.signIns?.find(({ attemptId }) => attemptId === result.attemptId);
        if (challenge !== undefined) await reportOne(call, challenge, failure);
      }
    },
  };
}

export async function runApprovedCalls(input: {
  readonly allowTaskPromotion?: boolean;
  readonly approvals: readonly ApprovedCall[];
  readonly beforeToolStart?: () => Promise<void>;
  readonly continuations?: readonly ContinuationDriver[];
  readonly ctx: AlsContext;
  readonly event?: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly tools: HarnessToolLookup;
  readonly approvalMemory?: ApprovalMemory;
  readonly messages: readonly ModelMessage[];
  readonly publish: HandleEventFn;
  readonly abortSignal: AbortSignal | undefined;
  readonly telemetry?: TelemetryOptions;
  readonly lockQueue?: LockQueue;
  readonly responderOf?: (approval: ApprovedCall) => SessionAuthContext | undefined;
  readonly schedule?: ReadonlyMap<string, ToolCallScheduleDirective>;
  readonly view: () => Pick<SessionView, "projection">;
  readonly signIns?: SignInReports;
}): Promise<
  Pick<CallBatch, "clearances" | "continuations" | "workflow"> & {
    readonly approvals: readonly ApprovalAsk[];
    readonly promotedTasks: readonly PromotedTaskCall[];
    readonly settled: readonly CallResult[];
    readonly signIns: readonly ToolSignIn[];
  }
> {
  const reportSignIns = (input.signIns ?? signInReports(input)).report;
  const batch = await executeCalls(
    input.approvals.map((approval) => {
      const responder = input.responderOf?.(approval);
      return {
        ...approval.call,
        ...(responder !== undefined && { responder }),
        beforeResult: ({ failure, invoked }) =>
          reportSignIns(approval, invoked ? failure : undefined),
      };
    }),
    definedFields({
      abortSignal: input.abortSignal,
      allowTaskPromotion: input.allowTaskPromotion === true,
      approvalMemory: input.approvalMemory,
      beforeToolStart: input.beforeToolStart,
      continuations: input.continuations,
      ctx: input.ctx,
      event: input.event,
      excludedTools: input.excludedTools,
      messages: input.messages,
      mode: "recheck" as const,
      publish: input.publish,
      ...(input.lockQueue !== undefined && { lockQueue: input.lockQueue }),
      ...(input.schedule !== undefined && { schedule: input.schedule }),
      telemetry: input.telemetry,
      tools: input.tools,
      view: input.view,
    }),
  );
  return {
    approvals: batch.asks,
    clearances: batch.clearances,
    continuations: batch.continuations,
    promotedTasks: batch.promoted,
    settled: [...batch.settled, ...batch.denied],
    signIns: batch.signIns,
    workflow: batch.workflow,
  };
}
