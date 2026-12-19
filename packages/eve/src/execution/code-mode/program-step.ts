import { asSchema, type ToolCallPart } from "ai";

import {
  agentLimitMessage,
  PROGRAM_MAX_CALLS,
  PROGRAM_MAX_INLINE_CALLS,
} from "#execution/code-mode/limits.js";
import {
  programFailure,
  programResult,
  truncateProgramModelOutput,
} from "#execution/code-mode/result.js";
import {
  ProgramCallError,
  runProgramSandbox,
  type ProgramRequest,
  type ProgramSandboxOutcome,
} from "#execution/code-mode/sandbox.js";
import {
  programEntry,
  programInputIssue,
  programSearch,
} from "#execution/catalog/catalog-tools.js";
import { connectionToolOutputSchema } from "#execution/catalog/connection-entry.js";
import { narrowStepCatalog, type StepCatalog } from "#execution/catalog/step-catalog.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import {
  createPresentedRuntimeActionRequestFromToolCall,
  projectToolLabel,
} from "#execution/tool-port/action-presentation.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import {
  approvalRequest,
  executeToolCall,
  publishDenial,
  type ToolSignIn,
} from "#execution/tool-port/call-executor.js";
import { toJsonValue } from "#harness/call-facts.js";
import { approvedClearance, type Clearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { askStepApprovals, humanInputContext, stopForSignIn } from "#execution/hitl/intake.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import { frameworkToolNames } from "#execution/model-port/call/tools.js";
import { startContinuation } from "#execution/core/continuation-driver.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import {
  collectProgramWorkflowCalls,
  programCallKind,
  splitProgramAgentInput,
} from "#execution/code-mode/program-calls.js";
import { withoutModelOutput } from "#execution/tasks/tool-entry-point.js";
import { requestCall, settleCall, startCall } from "#harness/session-machine/calls.js";
import {
  batchCall,
  batchMessages,
  interruptedProgramCall,
  programAsContinuation,
  programCallId,
  programResultOf,
  withSettledCall,
  type ProgramCallResult,
  type ProgramRun,
} from "#execution/code-mode/programs.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import {
  endContinuation,
  saveContinuations,
  settle,
  suspendStep,
} from "#harness/session-machine/transitions.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { decideApproval, isRunnableTool } from "#harness/tools.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { callRun, runTurn } from "#protocol/session-projection/selectors.js";
import { isMcpContentBlockList } from "#connections/runtime/tool-result.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { toModelSchema, toOutputSchema } from "#tools/schema.js";

export const PROGRAM_STEERED_MESSAGE = "Stopped early because a new message arrived.";

const PROGRAM_TOOL_PRELUDE = [
  `const tools = new Proxy(Object.freeze({}), { get: (_target, name) => typeof name !== "string" || name === "then" || name === "toJSON" ? undefined : (input) => __bridge("call", { name, input: input === undefined ? {} : input }) });`,
  `const search = (input) => __bridge("search", { input });`,
  `const ctx = Object.freeze({ agent: (name, input) => __bridge("call", { name, input: input === undefined ? {} : input }) });`,
].join(" ");

type ParkedCall = { readonly call: ToolCallPart } & (
  | { readonly kind: "approval"; readonly ask: ApprovalAsk }
  | {
      readonly kind: "dispatch";
      readonly clearance: Clearance;
      readonly continuation?: ToolContinuation;
    }
  | { readonly kind: "sign-in"; readonly signIn: ToolSignIn }
);

export async function runProgramStep(
  runtime: StepRuntime,
  store: SessionStore,
  program: ProgramRun,
): Promise<StepResult> {
  const baseCatalog = await stepCatalog(stepSourceOf(runtime, store));
  const excludedTools =
    program.excludedTools !== undefined && program.excludedTools.length > 0
      ? new Set(program.excludedTools)
      : undefined;
  const catalog =
    excludedTools !== undefined ? narrowStepCatalog(baseCatalog, excludedTools) : baseCatalog;
  runtime.setFrameworkTools(frameworkToolNames(catalog));
  await startProgram(runtime, store, program, baseCatalog);

  let current = program;
  const parked = new Map<number, ParkedCall>();
  const inline = createLimiter(PROGRAM_MAX_INLINE_CALLS);
  const programEnd = new AbortController();
  const abortSignal = runtime.config.abortSignal
    ? AbortSignal.any([runtime.config.abortSignal, programEnd.signal])
    : programEnd.signal;
  const pendingExecutions = new Set<Promise<unknown>>();
  const trackExecution = (execution: Promise<unknown>) => {
    pendingExecutions.add(execution);
    const remove = () => pendingExecutions.delete(execution);
    void execution.then(remove, remove);
  };
  const telemetry = attemptTelemetry(runtime, store, program.callId);
  const steering = runtime.config.steeringSignal;
  const stopped = () => steering?.aborted === true;
  const settled = async (
    call: { readonly toolName: string; readonly input: unknown },
    result: ProgramCallResult,
  ) => {
    current = withSettledCall(current, call, result);
    return await programOutput(catalog, call.toolName, result);
  };

  const call = async (
    request: ProgramRequest,
    { input, name }: { readonly name: string; readonly input: unknown },
  ): Promise<JsonValue> => {
    if (request.resumed !== undefined) {
      return await programOutput(catalog, name, request.resumed.resolution as ProgramCallResult);
    }
    const callId = programCallId(program.callId, request.index);
    const recovered = program.recovered?.[callId];
    if (recovered !== undefined && (recovered.started || recovered.outcome !== undefined)) {
      if (recovered.name !== "" && recovered.name !== name) {
        throw new ProgramCallError(replayDivergedMessage(name));
      }
      return await settled(
        { input, toolName: name },
        interruptedProgramCall(asInterruptedCall(recovered)),
      );
    }
    if (stopped()) throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
    if (request.index > PROGRAM_MAX_CALLS) throw new ProgramCallError(callLimitMessage(name));

    if (
      excludedTools?.has(name) &&
      baseCatalog.get(program.toolName)?.workflowProgram?.exclude?.includes(name) &&
      baseCatalog.callable.get(name) !== undefined
    ) {
      throw new ProgramCallError(`"${name}" is unavailable in this program; call it directly.`);
    }
    const resolved = programEntry(catalog.callable, name);
    if ("issue" in resolved) throw new ProgramCallError(resolved.issue);
    const { entry } = resolved;
    const kind = programCallKind(entry);
    const split = kind === "agent" ? splitProgramAgentInput(name, input) : { input };
    if ("issue" in split) throw new ProgramCallError(split.issue);
    const checked = await checkProgramInput(catalog, entry, split.input, callId);
    const toolInput: JsonObject =
      "outputSchema" in split && split.outputSchema !== undefined
        ? { ...checked, outputSchema: split.outputSchema }
        : checked;
    const childContinuation =
      !isRunnableTool(entry) && entry.workflowId === undefined
        ? startContinuation(runtime.config.continuations, {
            callId,
            definition: entry,
            event: program.event,
            ...(program.excludedTools !== undefined && { excludedTools: program.excludedTools }),
            input: toolInput,
            toolName: name,
          })
        : undefined;
    if (
      childContinuation?.kind === "core-subagent" &&
      "outputSchema" in split &&
      split.outputSchema !== undefined
    ) {
      throw new ProgramCallError(
        `Tool "${name}" does not support outputSchema on core-subagent continuations.`,
      );
    }
    const isAgentCall =
      kind === "agent" ||
      (childContinuation?.kind === "core-subagent" &&
        isObject(childContinuation.state) &&
        childContinuation.state.op === undefined);
    if (isAgentCall) {
      if (current.agentCalls >= program.maxSubagents) {
        throw new ProgramCallError(agentLimitMessage(program.maxSubagents, name));
      }
      current = { ...current, agentCalls: current.agentCalls + 1 };
    }

    const toolCall = batchCall(callId, name, toolInput);
    await requestProgramCall(store, program, catalog, toolCall);
    const action = { callId, input: toolInput, toolName: name };

    if (!isRunnableTool(entry)) {
      const decision = await decideApproval(entry, {
        abortSignal: runtime.config.abortSignal,
        approvalMemory: humanInputContext(store).approvalMemory,
        callId,
        input: toolInput,
      });
      if (decision.denied) {
        const denial = await publishDenial(action, {
          publish: store.publish,
          reason: decision.reason,
        });
        return await settled(action, resultOf(denial.settled[0]?.part, undefined));
      }
      parked.set(
        request.index,
        decision.awaitsPerson === true
          ? {
              ask: {
                ...approvalRequest(toolCall, entry),
                ...(decision.callerOnly === true && { callerOnly: true as const }),
                remember: decision.remember,
              },
              call: toolCall,
              kind: "approval",
            }
          : {
              call: toolCall,
              clearance: requireDecisionClearance(decision.clearance, callId),
              ...(childContinuation !== undefined && { continuation: childContinuation }),
              kind: "dispatch",
            },
      );
      return request.interrupt();
    }

    const outcome = await inline(async () => {
      if (stopped()) throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
      return await executeToolCall(
        action,
        {
          abortSignal,
          trackExecution,
          approvalMemory: humanInputContext(store).approvalMemory,
          beforeToolStart: async () => {
            await runtime.config.checkpoint?.(store.session());
          },
          ctx: runtime.ctx,
          definition: withoutModelOutput(entry),
          excludedTools: program.excludedTools,
          messages: store.session().history,
          publish: store.publish,
          telemetry,
        },
        "evaluate",
      );
    });
    if (outcome.awaitsApproval === true) {
      parked.set(request.index, {
        ask: {
          ...approvalRequest(toolCall, entry),
          ...(outcome.callerOnly === true && { callerOnly: true as const }),
          remember: outcome.remember,
        },
        call: toolCall,
        kind: "approval",
      });
      return request.interrupt();
    }
    if (outcome.signIn !== undefined) {
      parked.set(request.index, { call: toolCall, kind: "sign-in", signIn: outcome.signIn });
      return request.interrupt();
    }
    return await settled(
      action,
      resultOf(outcome.settled[0]?.part, outcome.toolResults[0]?.output),
    );
  };

  const search = async (request: ProgramRequest, input: unknown): Promise<JsonValue> => {
    if (request.resumed !== undefined) {
      return await programOutput(
        catalog,
        SEARCH_TOOL_NAME,
        request.resumed.resolution as ProgramCallResult,
      );
    }
    const callId = programCallId(program.callId, request.index);
    const recovered = program.recovered?.[callId];
    if (recovered !== undefined && (recovered.started || recovered.outcome !== undefined)) {
      if (recovered.name !== "" && recovered.name !== SEARCH_TOOL_NAME) {
        throw new ProgramCallError(replayDivergedMessage(SEARCH_TOOL_NAME));
      }
      return await settled(
        { input: input ?? {}, toolName: SEARCH_TOOL_NAME },
        interruptedProgramCall(asInterruptedCall(recovered)),
      );
    }
    if (stopped()) throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
    if (request.index > PROGRAM_MAX_CALLS) throw new ProgramCallError(callLimitMessage("search"));
    if (excludedTools?.has(SEARCH_TOOL_NAME)) {
      throw new ProgramCallError(`"${SEARCH_TOOL_NAME}" is not available in this call.`);
    }

    const searchEntry = catalog.get(SEARCH_TOOL_NAME);
    if (
      searchEntry !== undefined &&
      searchEntry.approval !== undefined &&
      isRunnableTool(searchEntry)
    ) {
      const toolInput = await checkProgramInput(catalog, searchEntry, input ?? {}, callId);
      const toolCall = batchCall(callId, SEARCH_TOOL_NAME, toolInput);
      await requestProgramCall(store, program, catalog, toolCall);
      const action = { callId, input: toolInput, toolName: SEARCH_TOOL_NAME };
      const outcome = await inline(async () => {
        if (stopped()) throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
        return await executeToolCall(
          action,
          {
            abortSignal,
            trackExecution,
            approvalMemory: humanInputContext(store).approvalMemory,
            beforeToolStart: async () => {
              await runtime.config.checkpoint?.(store.session());
            },
            ctx: runtime.ctx,
            definition: withoutModelOutput(searchEntry),
            excludedTools: program.excludedTools,
            messages: store.session().history,
            publish: store.publish,
            telemetry,
          },
          "evaluate",
        );
      });
      if (outcome.awaitsApproval === true) {
        parked.set(request.index, {
          ask: {
            ...approvalRequest(toolCall, searchEntry),
            ...(outcome.callerOnly === true && { callerOnly: true as const }),
            remember: outcome.remember,
          },
          call: toolCall,
          kind: "approval",
        });
        return request.interrupt();
      }
      if (outcome.signIn !== undefined) {
        parked.set(request.index, { call: toolCall, kind: "sign-in", signIn: outcome.signIn });
        return request.interrupt();
      }
      return await settled(
        action,
        resultOf(outcome.settled[0]?.part, outcome.toolResults[0]?.output),
      );
    }

    try {
      return toJsonValue(
        await programSearch(catalog.callable, input, runtime.ctx, program.excludedTools),
      );
    } catch (error) {
      throw new ProgramCallError(toErrorMessage(error));
    }
  };

  let outcome: ProgramSandboxOutcome;
  try {
    outcome = await runProgramSandbox({
      abortSignal: runtime.config.abortSignal,
      callId: program.callId,
      code: program.code,
      errorName: "ToolError",
      handlers: {
        call: {
          handle: (request, payload) => call(request, readCall(payload)),
          label: "tools call",
        },
        search: {
          handle: (request, payload) => search(request, readSearch(payload)),
          label: "search()",
        },
      },
      prelude: PROGRAM_TOOL_PRELUDE,
      resume:
        program.continuation === undefined
          ? undefined
          : {
              continuation: program.continuation,
              resolutions: program.resolutions.map(({ interruptionId, result }) => ({
                interruptionId,
                value: result,
              })),
            },
      security: program.security,
    });
  } catch (error) {
    throwIfTurnAborted(runtime.config.abortSignal);
    throw error;
  } finally {
    programEnd.abort();
    if (pendingExecutions.size > 0) await drainCancelledCalls(pendingExecutions);
  }
  throwIfTurnAborted(runtime.config.abortSignal);

  if (outcome.status !== "interrupted")
    return finishProgram(runtime, store, baseCatalog, current, outcome);
  if (stopped())
    return finishProgram(runtime, store, baseCatalog, current, { error: PROGRAM_STEERED_MESSAGE });
  return parkProgram(runtime, store, catalog, current, outcome, parked);
}

export async function stopProgram(
  runtime: StepRuntime,
  store: SessionStore,
  program: ProgramRun,
): Promise<void> {
  const catalog = await stepCatalog(stepSourceOf(runtime, store));
  await startProgram(runtime, store, program, catalog);
  await finishProgram(runtime, store, catalog, program, { error: PROGRAM_STEERED_MESSAGE });
}

async function startProgram(
  runtime: StepRuntime,
  store: SessionStore,
  program: ProgramRun,
  catalog: StepCatalog,
): Promise<void> {
  if (store.view().projection.view.calls[program.callId]?.status !== "requested") return;
  const definition = catalog.get(program.toolName);
  if (definition === undefined) return;
  const clearance =
    approvedClearance(store.view().projection.view, program.callId) ??
    (
      await decideApproval(definition, {
        abortSignal: runtime.config.abortSignal,
        callId: program.callId,
        input: { js: program.code },
      })
    ).clearance;
  if (clearance !== undefined) await store.publish(startCall(clearance));
}

async function requestProgramCall(
  store: SessionStore,
  program: ProgramRun,
  catalog: StepCatalog,
  toolCall: ToolCallPart,
): Promise<void> {
  const requested = store.view().projection.view.calls[toolCall.toolCallId];
  if (requested !== undefined) {
    if (requested.capability.name === toolCall.toolName && requested.status === "requested") return;
    throw new ProgramCallError(replayDivergedMessage(toolCall.toolName));
  }
  const { action, hidden, presentationLabel } = createPresentedRuntimeActionRequestFromToolCall({
    toolCall: toolCall as never,
    tools: catalog,
  });
  await store.publish(
    requestCall({ action, hidden, label: presentationLabel, owner: { callId: program.callId } }),
  );
}

async function checkProgramInput(
  catalog: StepCatalog,
  entry: HarnessToolDefinition,
  input: unknown,
  callId: string,
): Promise<JsonObject> {
  const checked = await checkToolCallInput(entry, input, callId);
  if (checked.kind === "valid") return checked.value;
  throw new ProgramCallError(
    checked.kind === "threw"
      ? toErrorMessage(checked.error)
      : programInputIssue(catalog.callable, entry, checked.message),
  );
}

async function parkProgram(
  runtime: StepRuntime,
  store: SessionStore,
  catalog: StepCatalog,
  program: ProgramRun,
  outcome: Extract<ProgramSandboxOutcome, { readonly status: "interrupted" }>,
  parked: ReadonlyMap<number, ParkedCall>,
): Promise<StepResult> {
  const pending = outcome.pending.map(({ index, interruptionId }) => {
    const call = parked.get(index);
    if (call === undefined) {
      throw new Error(`Program call ${String(index)} stopped the program without a reason.`);
    }
    return { call, interruptionId };
  });
  const { recovered: _recovered, ...kept } = program;
  const next: ProgramRun = {
    ...kept,
    continuation: outcome.continuation,
    pending: pending.map(({ call, interruptionId }) => ({
      callId: call.call.toolCallId,
      interruptionId,
    })),
    resolutions: [],
  };
  await store.apply(saveContinuations(store.view(), [next].map(programAsContinuation)));

  const calls = pending.map(({ call }) => call);
  const requests = calls.flatMap((call) => (call.kind === "approval" ? [call.ask] : []));
  const signIn = resolveInlineAuthorizationInterrupt({
    signIns: calls.flatMap((call) => (call.kind === "sign-in" ? [call.signIn] : [])),
  });
  const dispatchCalls = calls.flatMap((call) =>
    call.kind === "dispatch"
      ? [
          {
            callId: call.call.toolCallId,
            clearance: call.clearance,
            ...(call.continuation !== undefined && { continuation: call.continuation }),
            input: call.call.input as JsonObject,
            toolName: call.call.toolName,
          },
        ]
      : [],
  );
  const childContinuations =
    signIn === undefined
      ? dispatchCalls.flatMap((call) =>
          call.continuation === undefined ? [] : [call.continuation],
        )
      : [];
  const workflowDispatchCalls = dispatchCalls.filter((call) => call.continuation === undefined);
  const batch = {
    event: program.event,
    excludedTools: program.excludedTools,
    messages: batchMessages(calls.map(({ call }) => call)),
    program: { callId: program.callId },
    tasks: signIn === undefined ? collectProgramWorkflowCalls(workflowDispatchCalls, catalog) : [],
  };
  if (requests.length > 0) {
    await askStepApprovals(runtime, store, { ...batch, requests, tools: catalog });
  } else {
    await store.apply(suspendStep(store.view(), batch));
  }
  if (childContinuations.length > 0) {
    await store.apply(saveContinuations(store.view(), childContinuations));
  }
  const signInInterrupt =
    signIn === undefined
      ? undefined
      : {
          ...signIn,
          calls: [
            ...signIn.calls,
            ...dispatchCalls.map(({ callId, input, toolName }) => ({
              call: { callId, input, toolName },
              connections: signIn.challenges.map((challenge) => challenge.name),
            })),
          ],
        };
  const result =
    signInInterrupt === undefined
      ? parkSession(runtime, store)
      : await stopForSignIn(runtime, store, signInInterrupt);
  return result.outcome.kind === "continue"
    ? { ...result, outcome: { kind: "continue", checkpoint: true } }
    : result;
}

async function finishProgram(
  runtime: StepRuntime,
  store: SessionStore,
  catalog: StepCatalog,
  program: ProgramRun,
  outcome:
    | { readonly error: string; readonly logs?: readonly string[] }
    | { readonly result: JsonValue; readonly logs?: readonly string[] },
): Promise<StepResult> {
  const failed = "error" in outcome;
  const output: JsonObject = {
    ...programResult(
      failed ? { ...outcome, error: programFailure(outcome.error, program.counts) } : outcome,
      program.counts,
    ),
    ...(program.unfinished.length > 0 && {
      notCompleted: program.unfinished.map((call) => ({ ...call })),
    }),
  };
  await store.apply(endContinuation(store.view(), program.callId));
  if (store.view().projection.view.calls[program.callId]?.status !== "settled") {
    await store.publish(
      settleCall(
        createRuntimeToolResultFromValue({
          callId: program.callId,
          isError: failed,
          output,
          toolName: program.toolName,
        }),
        {
          label: failed
            ? undefined
            : projectToolLabel(
                catalog.get(program.toolName),
                "complete",
                { js: program.code },
                output,
              ),
        },
      ),
    );
  }
  const part: ToolResultPart = {
    output: modelOutput(output, failed),
    toolCallId: program.callId,
    toolName: program.toolName,
    type: "tool-result",
  };
  await store.apply(settle(store.view(), { results: [{ part }] }, runtime.config.continuations));
  return { outcome: { kind: "continue", checkpoint: true }, session: store.session() };
}

function modelOutput(output: JsonObject, failed: boolean): ToolResultPart["output"] {
  const projected = truncateProgramModelOutput(output);
  if (projected.type === "text") {
    return { type: failed ? "error-text" : "text", value: projected.value };
  }
  return { type: failed ? "error-json" : "json", value: output };
}

function resultOf(part: ToolResultPart | undefined, output: unknown): ProgramCallResult {
  if (part === undefined) {
    return { error: "This call did not run.", outcome: "interrupted", status: "failed" };
  }
  const { type } = part.output;
  return type === "error-text" || type === "error-json" || type === "execution-denied"
    ? programResultOf(part.output)
    : { output: toJsonValue(output), status: "completed" };
}

async function programOutput(
  catalog: StepCatalog,
  name: string,
  result: ProgramCallResult,
): Promise<JsonValue> {
  if (result.status !== "completed") throw new ProgramCallError(result.error);
  const resolved = programEntry(catalog.callable, name);
  const outputSchema = await resolveProgramOutputSchema(
    catalog,
    name,
    "entry" in resolved ? resolved.entry.outputSchema : undefined,
    result.output,
  );
  if (outputSchema === undefined) return result.output;
  const schema = asSchema(toModelSchema(outputSchema, "output"));
  const checked = await schema.validate?.(result.output);
  if (checked === undefined || checked.success) return result.output;
  throw new ProgramCallError(
    `InvalidToolOutput: "${name}" returned a value that doesn't match its output schema: ${toErrorMessage(checked.error)}`,
  );
}

async function resolveProgramOutputSchema(
  catalog: StepCatalog,
  name: string,
  directSchema: HarnessToolDefinition["outputSchema"],
  output: JsonValue,
): Promise<HarnessToolDefinition["outputSchema"]> {
  if (directSchema !== undefined) return directSchema;
  if (catalog.callable.registry === undefined) return undefined;
  const remote = await connectionToolOutputSchema(
    catalog.callable.registry,
    catalog.callable.connections,
    name,
  );
  if (remote === undefined) return undefined;
  if (
    remote.protocol === "openapi" &&
    (!isObject(output) ||
      typeof output.status !== "number" ||
      output.status < 200 ||
      output.status >= 300 ||
      output.status === 204 ||
      output.status === 205)
  ) {
    return undefined;
  }
  if (remote.protocol === "mcp" && isMcpContentBlockList(output)) {
    return undefined;
  }
  return toOutputSchema(remote.schema);
}

function replayDivergedMessage(toolName: string): string {
  return `EXECUTE_REPLAY_DIVERGED: after an interruption the program made a different call than before, so "${toolName}" was not called. Programs must make the same calls when they run again.`;
}

function readCall(payload: unknown): { readonly name: string; readonly input: unknown } {
  if (!isObject(payload) || typeof payload.name !== "string" || payload.name === "") {
    throw new ProgramCallError("Call a tool as tools.<name>(input), by its exact name.");
  }
  return { input: payload.input, name: payload.name };
}

function readSearch(payload: unknown): unknown {
  return isObject(payload) ? payload.input : undefined;
}

function asInterruptedCall(call: NonNullable<ProgramRun["recovered"]>[string]) {
  return { ...call, outcome: call.outcome as never };
}

function requireDecisionClearance(clearance: Clearance | undefined, callId: string): Clearance {
  if (clearance === undefined) throw new Error(`Call "${callId}" has no clearance to dispatch.`);
  return clearance;
}

function callLimitMessage(name: string): string {
  return `EXECUTE_CALL_LIMIT_REACHED: a program may make at most ${String(PROGRAM_MAX_CALLS)} calls; "${name}" was not called.`;
}

function attemptTelemetry(runtime: StepRuntime, store: SessionStore, callId: string) {
  const view = store.view().projection.view;
  const call = view.calls[callId];
  const runId = call === undefined ? undefined : callRun(view, call);
  const run = runId === undefined ? undefined : view.runs[runId];
  if (run?.attempt === undefined) return undefined;
  return runtime.instrumentation?.prepareAttempt({
    attempt: run.attempt,
    isFrameworkTool: runtime.isFrameworkTool,
    runId: run.runId,
    stepIndex: run.step,
    turnId: runTurn(view, run.runId),
  }).telemetry;
}

async function drainCancelledCalls(pending: Set<Promise<unknown>>): Promise<void> {
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(deadline.resolve, 5_000);
  try {
    await Promise.race([Promise.allSettled(pending), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}
