import { registrationOf } from "#execution/core/tool-registration.js";
import {
  attachStepToolProvenance,
  StepToolProvenanceKey,
} from "#execution/tool-port/step-provenance.js";
import type { ApprovalMemory, RememberRequest } from "#approval/evaluation.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { approvedClearance, type Clearance } from "#harness/clearance.js";
import type { ApprovalAsk, SessionView, StepCoordinates } from "#harness/session-machine/view.js";
import type {
  ModelMessage,
  Telemetry,
  TelemetryOptions,
  ToolResultPart,
  ToolSet,
  TypedToolCall,
  TypedToolResult,
} from "ai";

import type { SkillLoadResultPart, StepCatalog } from "#shared/step-catalog.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import {
  type AuthorizationSignal,
  isAuthorizationSignal,
  modelFacingAuthorizationOutput,
} from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  changedSinceOffered,
  changedToolMessage,
  failedCall,
  TOOL_EXECUTION_DENIED_MESSAGE,
  unavailableToolMessage,
} from "#harness/approval-outcome.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import {
  type ContinuationDriver,
  type ContinuationStartInput,
  type InlineStartResult,
} from "#execution/core/continuation-driver.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import { projectToolSettlement } from "#execution/tool-port/project-tool-output.js";
import { skipProjectionOutputs } from "#execution/tool-port/tool-call-io.js";
import { isInvalidToolCall } from "#execution/tool-port/tool-call-input-errors.js";
import {
  attachApprovalToolDirectory,
  decideApproval,
  invokeTool,
  isRunnableTool,
  type RunnableTool,
} from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import {
  SessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import type { EagerInlineCalls } from "./eager-inline-calls.js";
import {
  type AlsContext,
  contextScopeValue,
  hasNativeAsyncContext,
  withContextScopeValue,
} from "#context/container.js";
import type { HandleEventFn, HarnessToolLookup } from "#harness/types.js";
import { createLogger, logError } from "#context/logging.js";
import { callProgress } from "#harness/call-facts.js";
import { settleCall, startCall } from "#harness/session-machine/calls.js";
import { withUsageCall } from "#harness/usage-sink.js";
import { withModelCall } from "#context/model-call-scope.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import { toError } from "#shared/errors.js";
import { resolveModelSchema } from "#tools/schema.js";
import { projectToolLabel } from "#execution/tool-port/action-presentation.js";
import { displayTitle } from "#protocol/session-projection/display-name.js";
import { snapshotValue } from "#shared/value-delta.js";
import { definedFields } from "#shared/objects.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";
import type { ToolCallScheduleDirective, ToolDirectory } from "#shared/harness-definition.js";
import { createLockQueue, type LockQueue } from "./tool-scheduling.js";

export interface CallResult {
  readonly part: SkillLoadResultPart;
}

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

export const APPROVED_CALL_INTERRUPTED_MESSAGE =
  "The turn was cancelled while this approved tool call was running. It may have partially run; it was not retried.";

type CallApproval = "recheck" | "evaluate";

const TOOL_START_CHECKPOINT = Symbol.for("eve.tool-start-checkpoint");

export function withToolStartCheckpoint<T>(checkpoint: () => Promise<void>, run: () => T): T {
  return withContextScopeValue(TOOL_START_CHECKPOINT, checkpoint, run);
}

export function runningStepCheckpoint(): (() => Promise<void>) | undefined {
  return contextScopeValue<() => Promise<void>>(TOOL_START_CHECKPOINT);
}

export interface ToolSignIn {
  readonly callId: string;
  readonly input: unknown;
  readonly toolName: string;
  readonly signal: AuthorizationSignal;
  readonly version?: string;
}

type CallTarget =
  | { readonly kind: "inline" }
  | {
      readonly kind: "continuation";
      readonly continuation: ToolContinuation;
      readonly driver: ContinuationDriver;
    }
  | { readonly kind: "unsupported"; readonly message: string };

function callTarget(
  drivers: readonly ContinuationDriver[] | undefined,
  start: Omit<ContinuationStartInput, "event"> & {
    readonly event: ContinuationStartInput["event"] | undefined;
  },
): CallTarget | undefined {
  const { definition, event } = start;
  if (definition === undefined) return undefined;
  if (event !== undefined && drivers !== undefined) {
    const startInput: ContinuationStartInput = { ...start, event };
    for (const driver of drivers) {
      const continuation = driver.start?.(startInput);
      if (continuation !== undefined) return { continuation, driver, kind: "continuation" };
    }
  }
  const reg = registrationOf(definition);
  if (reg?.kind === "durable") {
    return {
      kind: "unsupported",
      message: `Tool "${start.toolName}" is a resumable tool and requires a host that registers the "builtin-durable" continuation driver.`,
    };
  }
  if (typeof definition.workflowId === "string") {
    return {
      kind: "unsupported",
      message: `Tool "${start.toolName}" is a workflow tool and requires a host that registers the "workflow-tool" continuation driver.`,
    };
  }
  if (isRunnableTool(definition)) return { kind: "inline" };
  return undefined;
}

export interface CallOutcome {
  readonly callerOnly?: true;
  readonly remember?: RememberRequest;
  readonly clearance?: Clearance;
  readonly continuation?: ToolContinuation;
  readonly denied?: true;
  readonly settled: readonly CallResult[];
  readonly toolResults: readonly TypedToolResult<ToolSet>[];
  readonly awaitsApproval?: true;
  readonly signIn?: ToolSignIn;
}

interface RunnableToolCallInput {
  readonly abortSignal: AbortSignal | undefined;
  readonly trackExecution?: (execution: Promise<unknown>) => void;
  readonly approvalMemory?: ApprovalMemory;
  readonly beforeToolStart?: () => Promise<void>;
  readonly onSettled?: () => Promise<void>;
  readonly ctx: AlsContext;
  readonly definition: RunnableTool;
  readonly excludedTools?: readonly string[];
  readonly messages: readonly ModelMessage[];
  readonly publish: HandleEventFn;
  readonly telemetry?: TelemetryOptions;
  readonly modelCallId?: string;
  readonly beforeExecute?: () => void;
  readonly view?: () => Pick<SessionView, "projection"> & { readonly turn?: SessionView["turn"] };
  readonly responder?: SessionAuthContext;
  readonly toolDirectory?: ToolDirectory;
  readonly beforeResult?: (result: {
    readonly failure: Error | string | undefined;
    readonly invoked: boolean;
  }) => Promise<void>;
}

export async function executeToolCall(
  call: {
    readonly callId: string;
    readonly input: unknown;
    readonly toolName: string;
    readonly version?: string;
  },
  input: {
    readonly abortSignal: AbortSignal | undefined;
    readonly approvalMemory?: ApprovalMemory;
    readonly beforeToolStart?: () => Promise<void>;
    readonly onSettled?: () => Promise<void>;
    readonly continuations?: readonly ContinuationDriver[];
    readonly trackExecution?: (execution: Promise<unknown>) => void;
    readonly ctx: AlsContext;
    readonly definition: HarnessToolDefinition | undefined;
    readonly event?: StepCoordinates;
    readonly excludedTools?: readonly string[];
    readonly messages: readonly ModelMessage[];
    readonly programCall?: boolean;
    readonly publish: HandleEventFn;
    readonly searchable?: boolean;
    readonly telemetry?: TelemetryOptions;
    readonly modelCallId?: string;
    readonly beforeExecute?: () => void;
    readonly view?: () => Pick<SessionView, "projection"> & { readonly turn?: SessionView["turn"] };
    readonly responder?: SessionAuthContext;
    readonly toolDirectory?: ToolDirectory;
    readonly yieldSignal?: AbortSignal;
    readonly beforeResult?: (result: {
      readonly failure: Error | string | undefined;
      readonly invoked: boolean;
    }) => Promise<void>;
  },
  approval: CallApproval,
): Promise<CallOutcome> {
  const { callId, toolName } = call;
  const args = approval === "recheck" ? snapshotValue(call.input) : call.input;
  const { definition } = input;
  const settled: CallResult[] = [];
  const toolResults: TypedToolResult<ToolSet>[] = [];
  const deniedOutcome = async (
    message: string,
    options?: { readonly denied?: boolean; readonly failure?: string },
  ): Promise<CallOutcome> => {
    await input.beforeResult?.({ failure: options?.failure, invoked: false });
    const failed = await settleFailedCall(
      { callId, toolName },
      message,
      input.publish,
      toolResults,
    );
    return options?.denied === true ? { ...failed, denied: true } : failed;
  };
  if (approval === "recheck" && changedSinceOffered(call, definition)) {
    return deniedOutcome(changedToolMessage(toolName), { denied: true });
  }
  const view = input.view?.();
  const detached = view?.turn?.detached;
  const startBase = {
    callId,
    ctx: input.ctx,
    definition,
    ...(detached && { detached }),
    event: input.event,
    ...(input.excludedTools !== undefined && { excludedTools: input.excludedTools }),
    input: args,
    ...(input.programCall === true && { programCall: true as const }),
    toolName,
  };
  if (
    definition === undefined ||
    (approval === "recheck" &&
      !isRunnableTool(definition) &&
      callTarget(input.continuations, startBase) === undefined)
  ) {
    return deniedOutcome(unavailableToolMessage(toolName, input.searchable === true), {
      denied: true,
    });
  }
  let clearance: Clearance;
  let target: CallTarget | undefined;
  try {
    throwIfTurnAborted(input.abortSignal);
    const validation =
      approval === "recheck" && isRunnableTool(definition)
        ? await resolveModelSchema(definition.inputSchema, "input")?.validate?.(args)
        : undefined;
    if (validation?.success === false) {
      const message = `The approved input is no longer valid for tool "${toolName}". Request a new tool call and approval.`;
      return deniedOutcome(message, { failure: message });
    }
    const decision = await decideApproval(definition, {
      abortSignal: input.abortSignal,
      approvalMemory: input.approvalMemory,
      callId,
      input: args,
      recheck: approval === "recheck",
      toolDirectory: input.toolDirectory,
    });
    const approved =
      approval === "recheck" && input.view !== undefined
        ? approvedClearance(input.view().projection.view, callId)
        : undefined;
    if (decision.awaitsPerson === true && approved === undefined) {
      if (approval === "recheck")
        await input.beforeResult?.({ failure: undefined, invoked: false });
      return awaitingApprovalOutcome(decision, settled, toolResults);
    }
    if (decision.denied) {
      await input.beforeResult?.({
        failure: decision.reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
        invoked: false,
      });
      const denial = await publishDenial(
        { callId, input: args, toolName },
        { publish: input.publish, reason: decision.reason },
      );
      return { denied: true, settled: [...settled, ...denial.settled], toolResults };
    }
    const resolved = approved ?? decision.clearance;
    if (resolved === undefined) throw new Error(`Call "${callId}" has no clearance to run.`);
    target = callTarget(input.continuations, {
      ...startBase,
      ...(resolved.clearedBy !== undefined && { clearedBy: resolved.clearedBy }),
    });
    if (target?.kind === "unsupported") {
      return await deniedOutcome(target.message, { failure: target.message });
    }
    const canStartInline =
      target?.kind === "continuation" &&
      target.driver.startInline !== undefined &&
      (target.continuation.onSteer !== "keep" ||
        (definition.registration?.kind === "durable" && definition.registration.detaches === true));
    if (!canStartInline && (target?.kind !== "inline" || !isRunnableTool(definition))) {
      return {
        clearance: resolved,
        ...(target?.kind === "continuation" && { continuation: target.continuation }),
        settled,
        toolResults,
      };
    }
    clearance = resolved;
  } catch (error) {
    throwIfSessionStreamDead(error);
    if (input.abortSignal?.aborted === true) {
      throwIfTurnAborted(input.abortSignal);
      return { settled: [interruptedResult(callId, toolName)], toolResults };
    }
    return await failToolCall({ callId, toolName }, error, input, false, toolResults);
  }
  return await runClearedToolCall(
    { ...call, input: args },
    {
      ...input,
      definition: definition as RunnableTool,
      ...(target?.kind === "continuation" &&
        target.driver.startInline && {
          inlineStart: async (inlineOptions) =>
            (await target.driver.startInline!(target.continuation, definition, {
              abortSignal: input.abortSignal,
              ctx: input.ctx,
              messages: inlineOptions.messages,
              onProgress: inlineOptions.onProgress,
              ...(input.responder !== undefined && { responder: input.responder }),
              toolDirectory: input.toolDirectory,
              ...(input.yieldSignal !== undefined && { yieldSignal: input.yieldSignal }),
            })) ?? { continuation: target.continuation, kind: "continuation" as const },
        }),
    },
    approval,
    clearance,
  );
}

export async function runClearedToolCall(
  call: { readonly callId: string; readonly input: unknown; readonly toolName: string },
  input: RunnableToolCallInput & {
    readonly inlineStart?: (options: {
      readonly messages: readonly ModelMessage[];
      readonly onProgress: (partial: unknown) => Promise<void>;
    }) => Promise<InlineStartResult>;
    readonly onStarted?: () => void;
  },
  approval: CallApproval,
  clearance: Clearance,
): Promise<CallOutcome> {
  const { callId, toolName, input: args } = call;
  const { definition } = input;
  const settled: CallResult[] = [];
  const toolResults: TypedToolResult<ToolSet>[] = [];
  let started = false;
  let invoked = false;
  let inlineContinuation: ToolContinuation | undefined;
  let inlineDetached = false;
  let inlineDoneError = false;
  let inlineParked = false;
  let completed: CallResult | undefined;
  const abandon = approval === "evaluate" ? input.abortSignal : undefined;
  try {
    let output: unknown;
    let failed = false;
    let failure = "";
    let thrown: Error | undefined;
    const telemetry = toolTelemetry(input.telemetry, {
      callId: input.modelCallId ?? `approved:${callId}`,
      messages: [...input.messages],
      toolCall: { input: args, toolCallId: callId, toolName, type: "tool-call" },
    });
    input.beforeExecute?.();
    input.onStarted?.();
    started = true;
    await input.publish(startCall(clearance));
    try {
      await input.beforeToolStart?.();
    } catch (error) {
      throw new SessionStreamWriteError(error);
    }
    throwIfTurnAborted(input.abortSignal);
    await telemetry.started();
    let executionMs = 0;
    const stepMessages = [...input.messages];
    const provenance = input.ctx.get(StepToolProvenanceKey);
    if (provenance !== undefined) {
      attachStepToolProvenance(stepMessages, {
        providerToolResults: [...provenance.providerToolResults],
        unfoldedMessages: provenance.unfoldedMessages,
      });
    }
    let progressActive = true;
    let pendingProgress: ReturnType<typeof callProgress> | undefined;
    let progressFlush: Promise<void> | undefined;
    const flushPendingProgress = (): Promise<void> => {
      if (progressFlush !== undefined) return progressFlush;
      progressFlush = (async () => {
        try {
          while (pendingProgress !== undefined && abandon?.aborted !== true) {
            const next = pendingProgress;
            pendingProgress = undefined;
            await input.publish(next).catch(() => {});
          }
        } finally {
          pendingProgress = undefined;
          progressFlush = undefined;
        }
      })();
      return progressFlush;
    };
    const publishProgress = (partial: unknown) => {
      if (!progressActive || abandon?.aborted === true) return;
      const visible = withoutSignInSecrets(partial);
      pendingProgress = callProgress(
        callId,
        visible,
        projectToolLabel(definition, "delta", args, visible),
      );
      void flushPendingProgress();
    };
    const executeOptions = definedFields({
      abortSignal: input.abortSignal,
      approval: input.responder !== undefined ? { responder: input.responder } : undefined,
      ctx: input.ctx,
      excludedTools: input.excludedTools,
      messages: stepMessages,
      onProgress: publishProgress,
      toolCallId: callId,
      toolDirectory: input.toolDirectory,
    });
    try {
      await telemetry.execute(async () => {
        const startedAt = performance.now();
        try {
          const run = async () => {
            invoked = true;
            try {
              if (input.inlineStart) {
                const startedInline = input.inlineStart({
                  messages: stepMessages,
                  onProgress: async (partial) => {
                    if (!progressActive || abandon?.aborted === true) return;
                    const visible = withoutSignInSecrets(partial);
                    await input.publish(
                      callProgress(
                        callId,
                        visible,
                        projectToolLabel(definition, "delta", args, visible),
                      ),
                    );
                  },
                });
                input.trackExecution?.(startedInline);
                startedInline.catch(() => {});
                const res = await raceAbort(startedInline, abandon);
                if (res.kind === "continuation") {
                  inlineContinuation = res.continuation;
                  inlineParked = true;
                  return;
                }
                if (res.kind === "detach") {
                  inlineContinuation = res.continuation;
                  inlineDetached = true;
                  output = res.receipt;
                } else {
                  output = res.output;
                }
                if (res.kind === "done" && res.isError) {
                  failed = true;
                  inlineDoneError = true;
                  failure = typeof output === "string" ? output : JSON.stringify(output);
                }
                return;
              }
              const executed = invokeTool(definition, args, executeOptions, clearance);
              if (isAsyncIterable(executed)) {
                for await (const partial of untilAborted(executed, abandon)) {
                  output = partial;
                  const visible = withoutSignInSecrets(partial);
                  await input.publish(
                    callProgress(
                      callId,
                      visible,
                      projectToolLabel(definition, "delta", args, visible),
                    ),
                  );
                }
              } else {
                const execution = Promise.resolve(executed);
                input.trackExecution?.(execution);
                output = await raceAbort(execution, abandon);
              }
            } finally {
              progressActive = false;
              if (abandon?.aborted === true) {
                pendingProgress = undefined;
              } else if (progressFlush !== undefined) {
                await raceAbort(progressFlush, abandon).catch(() => {});
              }
            }
          };
          await withUsageCall(callId, () => withModelCall(run), input.publish);
        } finally {
          executionMs = performance.now() - startedAt;
        }
      });
    } catch (error) {
      await telemetry.ended(
        { error, input: args, toolCallId: callId, toolName, type: "tool-error" },
        executionMs,
      );
      throwIfSessionStreamDead(error);
      throwIfTurnAborted(input.abortSignal);
      logError(log, "tool execution failed", error, { toolName, toolCallId: callId });
      failed = true;
      thrown = toError(error);
      output = thrown.message;
      failure = modelFacingError(error);
    }
    if (inlineParked) {
      return { clearance, continuation: inlineContinuation, settled, toolResults };
    }
    if (!failed) {
      await telemetry.ended(
        {
          input: args,
          output: withoutSignInSecrets(output),
          toolCallId: callId,
          toolName,
          type: "tool-result",
        },
        executionMs,
      );
    }
    if (!failed && isAuthorizationSignal(output)) {
      const signIn = { callId, input: args, signal: output, toolName };
      return {
        settled,
        signIn:
          definition.version === undefined ? signIn : { ...signIn, version: definition.version },
        toolResults,
      };
    }
    toolResults.push({
      input: args,
      output,
      toolCallId: callId,
      toolName,
      type: "tool-result",
    } as TypedToolResult<ToolSet>);
    const modelOutput = inlineDetached
      ? { type: "text" as const, value: String(output) }
      : await projectToolSettlement({
          callId,
          ctx: input.ctx,
          definition,
          isError: failed,
          output: failed && !inlineDoneError ? failure : output,
          projectErrorOutput: inlineDoneError,
          toolInput: args,
          toolName,
        });
    if (inlineDetached) skipProjectionOutputs.add(modelOutput);
    const skillLoad =
      !failed && modelOutput.type === "text" ? definition.skillLoad?.(args) : undefined;
    completed = {
      part: {
        output: modelOutput,
        ...(skillLoad !== undefined && { skillLoad }),
        toolCallId: callId,
        toolName,
        type: "tool-result",
      },
    };
    settled.push(completed);
    await input.beforeResult?.({ failure: failed ? thrown : undefined, invoked });
    await input.publish(
      settleCall(
        createRuntimeToolResultFromValue({
          callId,
          isError: failed,
          output: thrown ?? output,
          toolName,
        }),
        {
          label: failed ? undefined : projectToolLabel(definition, "complete", args, output),
        },
      ),
    );
    await input.onSettled?.();
    return {
      ...(inlineContinuation && { clearance, continuation: inlineContinuation }),
      settled,
      toolResults,
    };
  } catch (error) {
    throwIfSessionStreamDead(error);
    if (input.abortSignal?.aborted === true) {
      if (!started) throwIfTurnAborted(input.abortSignal);
      if (completed !== undefined) return { settled: [completed], toolResults };
      return { settled: [interruptedResult(callId, toolName)], toolResults };
    }
    return await failToolCall({ callId, toolName }, error, input, invoked, toolResults);
  }
}

export async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return await promise;
  promise.catch(() => {});
  if (signal.aborted) signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

async function* untilAborted<T>(
  iterable: AsyncIterable<T>,
  signal: AbortSignal | undefined,
): AsyncIterable<T> {
  const iterator = iterable[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      const next = await raceAbort(iterator.next(), signal);
      if (next.done === true) {
        done = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!done && iterator.return !== undefined)
      await raceAbort(Promise.resolve(iterator.return()), signal);
  }
}

function modelFacingError(error: unknown): string {
  if (error === null || error === undefined) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.toString();
  return JSON.stringify(error);
}

function withoutSignInSecrets(output: unknown): unknown {
  return isAuthorizationSignal(output) ? modelFacingAuthorizationOutput(output) : output;
}

function interruptedResult(callId: string, toolName: string): CallResult {
  return {
    part: {
      output: { type: "error-text", value: APPROVED_CALL_INTERRUPTED_MESSAGE },
      toolCallId: callId,
      toolName,
      type: "tool-result",
    },
  };
}

type ToolExecutionStart = Parameters<NonNullable<Telemetry["onToolExecutionStart"]>>[0];
type ToolExecutionEnd = Parameters<NonNullable<Telemetry["onToolExecutionEnd"]>>[0];

function toolTelemetry(
  telemetry: TelemetryOptions | undefined,
  execution: Pick<ToolExecutionStart, "callId" | "messages" | "toolCall">,
): {
  readonly started: () => Promise<void>;
  readonly execute: (execute: () => PromiseLike<void>) => Promise<void>;
  readonly ended: (
    toolOutput: ToolExecutionEnd["toolOutput"],
    toolExecutionMs: number,
  ) => Promise<void>;
} {
  const integrations =
    telemetry === undefined || telemetry.isEnabled === false
      ? []
      : [telemetry.integrations ?? []].flat();
  const hideInputs = telemetry?.recordInputs === false;
  const hideOutputs = telemetry?.recordOutputs === false;
  const recorded = (toolOutput: ToolExecutionEnd["toolOutput"]): ToolExecutionEnd["toolOutput"] => {
    if (!hideInputs && !hideOutputs) return toolOutput;
    const kept: Record<string, unknown> = { ...toolOutput };
    if (hideInputs) kept.input = undefined;
    if (hideOutputs) {
      kept.output = undefined;
      kept.error = undefined;
    } else if (kept.error != null) {
      kept.error = new Error("AI SDK operation failed");
    }
    return kept as ToolExecutionEnd["toolOutput"];
  };
  const event = {
    ...execution,
    messages: hideInputs ? [] : execution.messages,
    toolCall: hideInputs ? { ...execution.toolCall, input: undefined } : execution.toolCall,
    functionId: telemetry?.functionId,
    recordInputs: telemetry?.recordInputs,
    recordOutputs: telemetry?.recordOutputs,
    toolContext: undefined,
  } as ToolExecutionStart;
  const notify = async (callback: (integration: Telemetry) => unknown) => {
    await Promise.allSettled(integrations.map(async (integration) => await callback(integration)));
  };
  return {
    started: () => notify((integration) => integration.onToolExecutionStart?.(event)),
    execute: async (execute) => {
      let wrapped: () => PromiseLike<void> = execute;
      for (const integration of integrations) {
        if (integration.executeTool === undefined) continue;
        const inner = wrapped;
        wrapped = () =>
          integration.executeTool!({
            ...event,
            execute: inner,
            toolCallId: execution.toolCall.toolCallId,
          });
      }
      await wrapped();
    },
    ended: (toolOutput, toolExecutionMs) =>
      notify((integration) =>
        integration.onToolExecutionEnd?.({
          ...event,
          toolExecutionMs,
          toolOutput: recorded(toolOutput),
        } as ToolExecutionEnd),
      ),
  };
}

export interface ExecutableCall {
  readonly callId: string;
  readonly input: unknown;
  readonly toolName: string;
  readonly version?: string;
  readonly responder?: SessionAuthContext;
  readonly beforeResult?: (result: {
    readonly failure: Error | string | undefined;
    readonly invoked: boolean;
  }) => Promise<void>;
}

export interface CallBatch {
  readonly settled: readonly CallResult[];
  readonly toolResults: readonly TypedToolResult<ToolSet>[];
  readonly asks: readonly ApprovalAsk[];
  readonly denied: readonly CallResult[];
  readonly continuations: readonly ToolContinuation[];
  readonly signIns: readonly ToolSignIn[];
  readonly clearances: Readonly<Record<string, Clearance>>;
}

export class BatchResultBudgetError extends Error {
  readonly actualBytes: number;
  readonly limitBytes: number;
  constructor(actualBytes: number, limitBytes: number) {
    super(`Tool batch results exceeded ${String(limitBytes)} bytes (${String(actualBytes)}).`);
    this.name = "BatchResultBudgetError";
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

const batchTextEncoder = /*#__PURE__*/ new TextEncoder();

function measureBatchOutcomeBytes(outcome: CallOutcome): number {
  let bytes = 0;
  for (const item of outcome.settled ?? []) {
    try {
      bytes += batchTextEncoder.encode(JSON.stringify(item.part.output)).byteLength;
    } catch {
      continue;
    }
  }
  if ((outcome.settled?.length ?? 0) === 0) {
    for (const item of outcome.toolResults ?? []) {
      try {
        bytes += batchTextEncoder.encode(JSON.stringify(item.output)).byteLength;
      } catch {
        continue;
      }
    }
  }
  return bytes;
}

export interface ExecuteCallsOptions {
  readonly mode: CallApproval;
  readonly abortSignal: AbortSignal | undefined;
  readonly approvalMemory?: ApprovalMemory;
  readonly beforeExecute?: () => void;
  readonly beforeToolStart?: () => Promise<void>;
  readonly continuations?: readonly ContinuationDriver[];
  readonly shouldStop?: () => boolean;
  readonly ctx: AlsContext;
  readonly eager?: EagerInlineCalls;
  readonly event?: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly maxConcurrency?: number;
  readonly maxResultBytes?: number;
  readonly messages: readonly ModelMessage[];
  readonly modelCallId?: string;
  readonly programCall?: boolean;
  readonly lockQueue?: LockQueue;
  readonly publish: HandleEventFn;
  readonly schedule?: ReadonlyMap<string, ToolCallScheduleDirective>;
  readonly telemetry?: TelemetryOptions;
  readonly tools: HarnessToolLookup;
  readonly view?: () => Pick<SessionView, "projection"> & { readonly turn?: SessionView["turn"] };
  readonly yieldSignal?: AbortSignal;
}

function awaitingApprovalOutcome(
  decision: { readonly callerOnly?: true; readonly remember?: CallOutcome["remember"] },
  settled: CallResult[] = [],
  toolResults: TypedToolResult<ToolSet>[] = [],
): CallOutcome {
  return {
    awaitsApproval: true,
    ...(decision.callerOnly === true && { callerOnly: true as const }),
    remember: decision.remember,
    settled,
    toolResults,
  };
}

export async function settleFailedCall(
  action: { readonly callId: string; readonly toolName: string },
  error: unknown,
  publish: HandleEventFn,
  toolResults: readonly TypedToolResult<ToolSet>[] = [],
): Promise<CallOutcome> {
  const failed = failedCall({ ...action, message: toError(error) });
  await publish(settleCall(failed.result));
  return { settled: [{ part: failed.part }], toolResults };
}

async function failToolCall(
  action: { readonly callId: string; readonly toolName: string },
  error: unknown,
  input: Pick<RunnableToolCallInput, "beforeResult" | "publish">,
  invoked: boolean,
  toolResults: readonly TypedToolResult<ToolSet>[],
): Promise<CallOutcome> {
  const failure = toError(error);
  logError(log, "tool call failed", error, {
    toolCallId: action.callId,
    toolName: action.toolName,
  });
  await input.beforeResult?.({ failure, invoked });
  return await settleFailedCall(action, failure, input.publish, toolResults);
}

async function drainCancelledCalls(pending: ReadonlySet<Promise<unknown>>): Promise<void> {
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(deadline.resolve, 5_000);
  try {
    await Promise.race([Promise.allSettled(pending), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function executeCalls(
  calls: readonly ExecutableCall[],
  options: ExecuteCallsOptions,
): Promise<CallBatch> {
  const maxResultBytes = options.maxResultBytes;
  const budgetController = maxResultBytes !== undefined ? new AbortController() : undefined;
  const onParentAbort =
    budgetController !== undefined
      ? () => budgetController.abort(options.abortSignal?.reason)
      : undefined;
  if (budgetController !== undefined && options.abortSignal !== undefined) {
    if (options.abortSignal.aborted) budgetController.abort(options.abortSignal.reason);
    else options.abortSignal.addEventListener("abort", onParentAbort!, { once: true });
  }
  const effectiveAbortSignal = budgetController?.signal ?? options.abortSignal;
  const searchable = options.tools.get(SEARCH_TOOL_NAME) !== undefined;
  const pendingExecutions = new Set<Promise<unknown>>();
  const trackExecution = (execution: Promise<unknown>) => {
    pendingExecutions.add(execution);
    const remove = () => pendingExecutions.delete(execution);
    void execution.then(remove, remove);
  };
  const onSettled =
    calls.length > 1 && options.beforeToolStart !== undefined
      ? async () => {
          if (pendingExecutions.size > 0 && effectiveAbortSignal?.aborted !== true) {
            queueMicrotask(() => {
              if (pendingExecutions.size > 0 && effectiveAbortSignal?.aborted !== true) {
                void options.beforeToolStart?.().catch(() => undefined);
              }
            });
          }
        }
      : undefined;
  const startedContinuations: {
    readonly continuation: ToolContinuation;
    readonly definition: HarnessToolDefinition;
    readonly driver: ContinuationDriver;
  }[] = [];
  const cancelAbandonedContinuations = async () => {
    if (startedContinuations.length === 0) return;
    const toolDirectory =
      "directory" in options.tools ? (options.tools as StepCatalog).directory : undefined;
    await Promise.allSettled(
      startedContinuations.map(({ continuation, definition, driver }) =>
        driver.cancelInline?.(continuation, definition, {
          ctx: options.ctx,
          toolDirectory,
        }),
      ),
    );
  };
  let retainedResultBytes = 0;
  let budgetError: BatchResultBudgetError | undefined;
  const lockQueue =
    options.lockQueue ??
    options.eager?.lockQueue ??
    (options.schedule !== undefined && options.schedule.size > 0 ? createLockQueue() : undefined);
  const lockBarriers = new Map<
    string,
    { readonly prior: Promise<void>; readonly release: () => void }
  >();
  if (lockQueue !== undefined) {
    const tailByLock = new Map<string, Promise<void>>();
    for (const call of calls) {
      const lock = options.schedule?.get(call.callId)?.lock;
      if (lock === undefined || lock === "") continue;
      const prior = tailByLock.get(lock) ?? Promise.resolve();
      const gate = Promise.withResolvers<void>();
      tailByLock.set(lock, gate.promise);
      lockBarriers.set(call.callId, { prior, release: () => gate.resolve() });
    }
  }
  const runCall = async (call: ExecutableCall) => {
    const { callId, input, toolName } = call;
    const definition = options.tools.get(toolName);
    const eagerEntry = options.mode === "evaluate" ? options.eager?.take(callId) : undefined;
    const barrier = lockBarriers.get(callId);
    const releaseBarrier = () => barrier?.release();
    try {
      let outcome: CallOutcome | undefined;
      const toolDirectory =
        "directory" in options.tools ? (options.tools as StepCatalog).directory : undefined;
      if (eagerEntry !== undefined && isRunnableTool(definition)) {
        const resolution = await eagerEntry.promise;
        if (resolution.kind === "executed") {
          outcome = resolution.outcome;
        } else if (resolution.kind === "decided") {
          if (resolution.decision.awaitsPerson === true) {
            outcome = awaitingApprovalOutcome(resolution.decision);
          } else {
            const denial = await publishDenial(call, {
              publish: options.publish,
              reason: resolution.decision.reason,
            });
            outcome = { denied: true, settled: denial.settled, toolResults: [] };
          }
        } else if (resolution.kind === "error") {
          throw resolution.error;
        } else if (resolution.kind === "aborted") {
          throwIfTurnAborted(effectiveAbortSignal);
          outcome = {
            settled: [interruptedResult(callId, toolName)],
            toolResults: [],
          };
        }
      }
      if (outcome === undefined) {
        const executeFallback = () => {
          if (budgetError !== undefined) throw budgetError;
          if (options.shouldStop?.()) {
            return Promise.resolve({ settled: [], toolResults: [] });
          }
          return executeToolCall(
            call,
            {
              ...options,
              abortSignal: effectiveAbortSignal,
              ...definedFields({
                beforeResult: call.beforeResult,
                definition,
                onSettled,
                responder: call.responder,
                searchable,
                toolDirectory,
                trackExecution,
              }),
            },
            options.mode,
          );
        };
        const lock = options.schedule?.get(callId)?.lock;
        if (lockQueue && lock) {
          await barrier?.prior;
          const queued = lockQueue.run(lock, executeFallback);
          releaseBarrier();
          outcome = await queued;
        } else {
          releaseBarrier();
          outcome = await executeFallback();
        }
      } else {
        releaseBarrier();
      }
      if (outcome.continuation !== undefined && definition !== undefined) {
        const driver = options.continuations?.find(
          (entry) => entry.kind === outcome!.continuation!.kind,
        );
        if (driver?.cancelInline !== undefined) {
          startedContinuations.push({
            continuation: outcome.continuation,
            definition,
            driver,
          });
        }
      }
      return {
        ask:
          outcome.awaitsApproval === true
            ? approvalAsk(
                { input, toolCallId: callId, toolName },
                definition,
                outcome,
                toolDirectory,
              )
            : undefined,
        callId,
        outcome,
      };
    } catch (error) {
      releaseBarrier();
      throwIfSessionStreamDead(error);
      throwIfTurnAborted(effectiveAbortSignal);
      if (options.mode === "recheck") throw error;
      return {
        callId,
        outcome: await settleFailedCall({ callId, toolName }, error, options.publish),
      };
    }
  };
  const checkBudget = (value: Awaited<ReturnType<typeof runCall>>): boolean => {
    if (maxResultBytes === undefined || budgetError !== undefined) return budgetError === undefined;
    retainedResultBytes += measureBatchOutcomeBytes(value.outcome);
    if (retainedResultBytes > maxResultBytes) {
      budgetError = new BatchResultBudgetError(retainedResultBytes, maxResultBytes);
      budgetController?.abort(budgetError);
      return false;
    }
    return true;
  };
  const max = !hasNativeAsyncContext
    ? 1
    : options.maxConcurrency && options.maxConcurrency > 0
      ? Math.floor(options.maxConcurrency)
      : calls.length;
  const runBatch = async () => {
    if (options.shouldStop?.()) return [];
    const results: PromiseSettledResult<Awaited<ReturnType<typeof runCall>>>[] = [];
    if (calls.length <= 1 || max >= calls.length) {
      const settledBatch = await Promise.allSettled(
        calls.map((c) =>
          runCall(c).then((value) => {
            if (!checkBudget(value)) throw budgetError!;
            return value;
          }),
        ),
      );
      if (budgetError !== undefined) return [];
      return settledBatch;
    }
    let cursor = 0;
    const worker = async () => {
      while (
        !effectiveAbortSignal?.aborted &&
        !options.shouldStop?.() &&
        budgetError === undefined &&
        cursor < calls.length
      ) {
        const i = cursor++;
        const settledOne = await runCall(calls[i]!).then(
          (value) => {
            if (!checkBudget(value)) return { reason: budgetError!, status: "rejected" as const };
            return { status: "fulfilled" as const, value };
          },
          (reason) => ({ reason, status: "rejected" as const }),
        );
        if (budgetError !== undefined) {
          results.length = 0;
          break;
        }
        results[i] = settledOne;
      }
    };
    await Promise.all(Array.from({ length: Math.min(max, calls.length) }, worker));
    return budgetError !== undefined ? [] : results.filter(Boolean);
  };
  let finished: PromiseSettledResult<Awaited<ReturnType<typeof runCall>>>[];
  try {
    finished = await runBatch();
  } finally {
    if (onParentAbort !== undefined) {
      options.abortSignal?.removeEventListener("abort", onParentAbort);
    }
  }
  if (budgetError !== undefined) {
    if (pendingExecutions.size > 0) await drainCancelledCalls(pendingExecutions);
    await cancelAbandonedContinuations();
    throw budgetError;
  }
  const completed = finished.flatMap((e) => (e.status === "fulfilled" ? [e.value] : []));
  const rejected = finished.find((e) => e.status === "rejected");
  const aborted = options.abortSignal?.aborted === true;
  if (aborted && pendingExecutions.size > 0) await drainCancelledCalls(pendingExecutions);
  if (rejected?.status === "rejected" && (options.mode === "evaluate" || !aborted)) {
    await cancelAbandonedContinuations();
    throw rejected.reason;
  }
  if (aborted && options.mode === "evaluate") {
    await cancelAbandonedContinuations();
    throwIfTurnAborted(options.abortSignal);
  }
  const asks: ApprovalAsk[] = [];
  const clearances: Record<string, Clearance> = {};
  const continuations: ToolContinuation[] = [];
  const denied: CallResult[] = [];
  const settled: CallResult[] = [];
  const signIns: ToolSignIn[] = [];
  const toolResults: TypedToolResult<ToolSet>[] = [];
  for (const { ask, callId, outcome: o } of completed) {
    if (ask) asks.push(ask);
    if (o.clearance) clearances[callId] = o.clearance;
    if (o.continuation) continuations.push(o.continuation);
    (o.denied ? denied : settled).push(...o.settled);
    if (o.signIn) signIns.push(o.signIn);
    toolResults.push(...o.toolResults);
  }
  return {
    asks,
    clearances,
    continuations,
    denied,
    settled,
    signIns,
    toolResults,
  };
}

export interface InlineCallResults {
  readonly continuations: CallBatch["continuations"];
  readonly parts: readonly ToolResultPart[];
  readonly toolResults: readonly TypedToolResult<ToolSet>[];
  readonly approvals: readonly ApprovalAsk[];
  readonly signIns: readonly ToolSignIn[];
  readonly policyApprovals?: Readonly<Record<string, Clearance>>;
}

export const NO_INLINE_CALLS: InlineCallResults = {
  approvals: [],
  continuations: [],
  parts: [],
  signIns: [],
  toolResults: [],
};

export async function executeInlineCalls(input: {
  readonly toolCalls: readonly TypedToolCall<ToolSet>[];
  readonly excludedCallIds: ReadonlySet<string>;
  readonly beforeToolStart?: ExecuteCallsOptions["beforeToolStart"];
  readonly continuations?: ExecuteCallsOptions["continuations"];
  readonly ctx: AlsContext;
  readonly event?: ExecuteCallsOptions["event"];
  readonly excludedTools?: ExecuteCallsOptions["excludedTools"];
  readonly tools: HarnessToolLookup;
  readonly approvalMemory?: ApprovalMemory;
  readonly messages: readonly ModelMessage[];
  readonly publish: HandleEventFn;
  readonly abortSignal: AbortSignal | undefined;
  readonly telemetry?: TelemetryOptions;
  readonly modelCallId?: string;
  readonly beforeExecute: () => void;
  readonly eager?: EagerInlineCalls;
  readonly schedule?: ReadonlyMap<string, ToolCallScheduleDirective>;
  readonly view?: ExecuteCallsOptions["view"];
  readonly yieldSignal?: AbortSignal;
}): Promise<InlineCallResults> {
  const calls = input.toolCalls
    .filter(
      (call) =>
        call.providerExecuted !== true &&
        !isInvalidToolCall(call) &&
        !input.excludedCallIds.has(call.toolCallId) &&
        input.tools.get(call.toolName) !== undefined,
    )
    .map((call) => ({ callId: call.toolCallId, input: call.input, toolName: call.toolName }));
  const batch = await executeCalls(calls, { ...input, mode: "evaluate" });
  return {
    approvals: batch.asks,
    continuations: batch.continuations,
    parts: [...batch.settled, ...batch.denied].map((result) => result.part),
    policyApprovals: batch.clearances,
    signIns: batch.signIns,
    toolResults: batch.toolResults,
  };
}

export async function publishDenial(
  call: { readonly callId: string; readonly input: unknown; readonly toolName: string },
  input: {
    readonly publish: HandleEventFn;
    readonly reason: string | undefined;
  },
): Promise<CallOutcome> {
  const part = {
    output: { reason: input.reason, type: "execution-denied" },
    toolCallId: call.callId,
    toolName: call.toolName,
    type: "tool-result",
  } satisfies ToolResultPart;
  await input.publish(
    settleCall(
      {
        callId: call.callId,
        isError: true,
        kind: "tool-result",
        output: {
          code: "TOOL_EXECUTION_DENIED",
          message: input.reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
          tool: { result: "not_run" },
        },
        toolName: call.toolName,
      },
      { rejected: true },
    ),
  );
  return { settled: [{ part }], toolResults: [] };
}

export function approvalRequest(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
  toolDirectory?: ToolDirectory,
): ApprovalAsk {
  const { toolCallId: callId, toolName } = call;
  const input = resolveToolCallInputObject(call.input, { callId, toolName });
  const label = projectToolLabel(definition, "start", input) ?? displayTitle(toolName);
  const prompt = authoredApprovalPrompt(call, definition, toolDirectory);
  return {
    call: {
      callId,
      input,
      toolName,
      ...(definition?.version !== undefined && { version: definition.version }),
    },
    interactionId: crypto.randomUUID(),
    request: {
      allowFreeform: false,
      display: "confirmation",
      kind: "approval",
      options: [
        { id: "approve", label: "Approve", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
      prompt: prompt ?? `Approve ${label}?`,
    },
  };
}

export function approvalAsk(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
  decision: Pick<CallOutcome, "callerOnly" | "remember">,
  toolDirectory?: ToolDirectory,
): ApprovalAsk {
  return {
    ...approvalRequest(call, definition, toolDirectory),
    ...(decision.callerOnly === true && { callerOnly: true as const }),
    remember: decision.remember,
  };
}

function authoredApprovalPrompt(
  call: Pick<TypedToolCall<ToolSet>, "input" | "toolCallId" | "toolName">,
  definition: HarnessToolDefinition | undefined,
  toolDirectory?: ToolDirectory,
): string | undefined {
  const approval = definition?.approval;
  if (approval === undefined || typeof approval === "function") return undefined;
  const input =
    typeof call.input === "object" && call.input !== null && !Array.isArray(call.input)
      ? (call.input as Record<string, unknown>)
      : {};
  const prompt = approval.prompt?.(
    attachApprovalToolDirectory(
      {
        callId: call.toolCallId,
        input: snapshotValue(input),
        toolName: call.toolName,
      },
      toolDirectory,
    ),
  );
  if (prompt !== undefined && typeof prompt !== "string") {
    throw new Error(`Tool "${call.toolName}" approval prompt must return a string.`);
  }
  return prompt;
}
