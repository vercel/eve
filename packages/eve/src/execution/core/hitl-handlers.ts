import type { ModelMessage } from "ai";

import type { ApprovalMemory } from "#approval/evaluation.js";
import { HitlHandlersRequiredError } from "#execution/core/hitl-error.js";
import type { StepRuntime, SessionStore } from "#execution/core/step-session.js";
import { parkSession } from "#execution/core/step-session.js";
import type { CoordinationToolCall } from "#execution/tool-port/coordination.js";
import type { ToolSignIn } from "#execution/tool-port/call-executor.js";
import type { Clearance } from "#harness/clearance.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { LimitAsk } from "#harness/hitl/budget-request.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { saveContinuations, suspendStep } from "#harness/session-machine/transitions.js";
import type {
  ApprovalAsk,
  ApprovedCall,
  Batch,
  StepCoordinates,
} from "#harness/session-machine/view.js";
import type {
  BackgroundTaskDispatchInput,
  HarnessStepInput,
  HarnessToolLookup,
  PromotedTaskCall,
  StepResult,
} from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";

export { HitlHandlersRequiredError };

export type HumanInputIntake =
  | { readonly kind: "stop"; readonly result: StepResult }
  | {
      readonly kind: "run";
      readonly input: HarnessStepInput | undefined;
      readonly message?: HarnessStepInput["message"];
      readonly consumedMessage: boolean;
      readonly opensTurn: boolean;
      readonly steer: boolean;
    };

export interface HitlRunnableCall {
  readonly batch: Batch;
  readonly approval: ApprovedCall;
}

export interface HumanDecisions {
  readonly limit?: { readonly granted: boolean };
  readonly approved: readonly HitlRunnableCall[];
  readonly settledApprovals: boolean;
}

export interface ParkBatchStep {
  readonly event: StepCoordinates;
  readonly messages: readonly ModelMessage[];
  readonly tools: HarnessToolLookup;
  readonly endsTurn?: true;
  readonly excludedTools?: readonly string[];
  readonly extendHistory?: readonly ModelMessage[];
  readonly program?: { readonly callId: string };
}

export interface ParkBatchInput {
  readonly asks?: readonly ApprovalAsk[];
  readonly clearances?: Readonly<Record<string, Clearance>>;
  readonly continuations?: readonly ToolContinuation[];
  readonly promoted?: readonly PromotedTaskCall[];
  readonly signIns?: readonly ToolSignIn[];
  readonly workflowCalls?: readonly CoordinationToolCall[];
}

export interface SignInInterruptInput {
  readonly challenges: readonly AuthorizationChallenge[];
  readonly calls?: readonly {
    readonly call: {
      readonly callId: string;
      readonly input: JsonObject;
      readonly toolName: string;
      readonly version?: string;
    };
    readonly connections: readonly string[];
  }[];
}

export interface HitlExecutionHandlers {
  readonly admitHumanInput: (
    runtime: StepRuntime,
    store: SessionStore,
    input: HarnessStepInput | undefined,
    options: { readonly takeQueued: boolean },
  ) => Promise<HumanInputIntake>;
  readonly settleHumanInput: (
    runtime: StepRuntime,
    store: SessionStore,
    intake: Extract<HumanInputIntake, { readonly kind: "run" }>,
  ) => Promise<HumanDecisions>;
  readonly applyHumanDecisions: (
    runtime: StepRuntime,
    store: SessionStore,
    decided: HumanDecisions,
  ) => Promise<StepResult | undefined>;
  readonly parkBatch: (
    runtime: StepRuntime,
    store: SessionStore,
    step: ParkBatchStep,
    batch: ParkBatchInput,
  ) => Promise<StepResult>;
  readonly stopForSignIn: (
    runtime: StepRuntime,
    store: SessionStore,
    signIn: SignInInterruptInput,
  ) => Promise<StepResult>;
  readonly requestBudgetContinuation: (
    runtime: StepRuntime,
    store: SessionStore,
    messages: readonly ModelMessage[],
    ask: LimitAsk,
  ) => Promise<StepResult>;
  readonly humanInputContext: (store: Pick<SessionStore, "view">) => {
    readonly approvalMemory: ApprovalMemory;
  };
}

export function resolveHitlHandlers(
  config: Pick<StepRuntime["config"], "continuations" | "harness" | "hitl">,
): HitlExecutionHandlers | undefined {
  return (
    config.hitl ??
    config.harness.hitl ??
    config.continuations?.find((driver) => driver.hitl !== undefined)?.hitl
  );
}

export function dispatchBackgroundCalls(
  runtime: StepRuntime,
  store: SessionStore,
  input: BackgroundTaskDispatchInput,
): readonly RuntimeWorkflowTaskRequest[] {
  const port = runtime.hostPorts?.host?.backgroundTasks;
  if (port === undefined) return [];
  const dispatched = port.dispatch(store.session(), input);
  store.setSession(dispatched.session);
  return dispatched.requests;
}

export async function parkOrDispatchBatch(
  runtime: StepRuntime,
  store: SessionStore,
  step: ParkBatchStep,
  batch: ParkBatchInput,
): Promise<StepResult> {
  const hasAsks = (batch.asks?.length ?? 0) > 0;
  const hasSignIns = (batch.signIns?.length ?? 0) > 0;
  if (hasAsks || hasSignIns) {
    const hitl = resolveHitlHandlers(runtime.config);
    if (hitl === undefined) {
      throw new HitlHandlersRequiredError(hasAsks ? "tool approvals" : "authorization sign-in");
    }
    return await hitl.parkBatch(runtime, store, step, batch);
  }
  return await commitParkedStep(runtime, store, step, batch);
}

export async function commitParkedStep(
  runtime: StepRuntime,
  store: SessionStore,
  step: ParkBatchStep,
  batch: Pick<ParkBatchInput, "clearances" | "continuations" | "promoted" | "workflowCalls">,
  options?: {
    readonly applyParked?: (parked: {
      readonly endsTurn?: true;
      readonly event: StepCoordinates;
      readonly excludedTools?: readonly string[];
      readonly messages: readonly ModelMessage[];
      readonly program?: { readonly callId: string };
      readonly tasks: readonly RuntimeWorkflowTaskRequest[];
    }) => Promise<void>;
    readonly skipDispatch?: boolean;
  },
): Promise<StepResult> {
  const tasks =
    options?.skipDispatch === true
      ? []
      : dispatchBackgroundCalls(runtime, store, {
          calls: batch.workflowCalls ?? [],
          clearances: batch.clearances ?? {},
          ...(step.program !== undefined && { owner: step.program.callId }),
          promoted: batch.promoted,
          tools: step.tools,
          turnId: step.event.turnId,
        });
  if (step.extendHistory !== undefined) {
    store.setSession(changeHistory(store.session(), { extend: step.extendHistory }));
  }
  const parked = definedFields({
    endsTurn: step.endsTurn === true ? (true as const) : undefined,
    event: step.event,
    excludedTools: step.excludedTools,
    messages: step.messages,
    program: step.program,
    tasks,
  });
  await (options?.applyParked !== undefined
    ? options.applyParked(parked)
    : store.apply(suspendStep(store.view(), parked)));
  if (options?.skipDispatch !== true && (batch.continuations?.length ?? 0) > 0) {
    await store.apply(saveContinuations(store.view(), batch.continuations!));
  }
  return parkSession(runtime, store);
}

export function attemptTelemetryOf(runtime: StepRuntime, store: SessionStore, callId: string) {
  const view = store.view().projection.view;
  const call = view.calls[callId];
  const run = call === undefined ? undefined : view.runs[callRun(view, call) ?? ""];
  return run?.attempt === undefined
    ? undefined
    : runtime.instrumentation?.prepareAttempt({
        attempt: run.attempt,
        isFrameworkTool: runtime.isFrameworkTool,
        runId: run.runId,
        stepIndex: run.step,
        turnId: runTurn(view, run.runId),
      }).telemetry;
}

export function withOwnOutputs(tools: HarnessToolLookup): HarnessToolLookup {
  return {
    get: (name) => {
      const def = tools.get(name);
      if (def?.toModelOutput === undefined) return def;
      const { toModelOutput: _projection, ...own } = def;
      return own;
    },
  };
}
