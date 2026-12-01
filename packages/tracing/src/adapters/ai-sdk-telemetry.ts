import { OpenTelemetry } from "@ai-sdk/otel";
import {
  INVALID_SPAN_CONTEXT,
  ProxyTracerProvider,
  SpanStatusCode,
  context,
  createContextKey,
  createTraceState,
  trace,
  type Context,
  type Span,
  type SpanOptions,
  type Tracer,
  type TracerProvider,
} from "@opentelemetry/api";
import { registerOTel } from "@vercel/otel";
import type { Telemetry } from "ai";
import { runTelemetry, type AgentRun, type TurnInput } from "../agent-run.js";
import { currentCapture } from "../capture.js";
import { intersectCapture } from "../core/content-policy.js";
import { currentAgentHandoff } from "../core/delegation.js";
import type { RunIdentity } from "../core/types.js";
import type {
  AttemptOperation,
  ModelOperation,
  Operation,
  ToolOperation,
  TurnOperation,
} from "../operations.js";
import { modelContent, modelUsage } from "./ai-sdk-payload.js";
import { telemetryTracerProviders } from "./otel.js";

type Event<K extends keyof Telemetry & `on${string}`> = Parameters<NonNullable<Telemetry[K]>>[0];

/** Options for `aiSdkTelemetry`. */
export interface AiSdkTelemetryOptions {
  /** Optional identity, capture, and placement overrides. Called once per AI SDK call. */
  readonly turn?: AiSdkTurnInput | ((call: { readonly callId: string }) => AiSdkTurnInput);
}

/** Turn overrides; omitted IDs are generated for each call. */
export type AiSdkTurnInput = Partial<Omit<TurnInput, "identity">> & {
  readonly identity?: Partial<RunIdentity>;
};

interface ActiveGeneration {
  readonly identity: RunIdentity;
  readonly operation: Operation;
  readonly toolCallId?: string;
}

interface Generation {
  readonly identity: RunIdentity;
  readonly turn: Promise<TurnOperation>;
  attempt?: Promise<AttemptOperation>;
  model?: Promise<ModelOperation>;
  modelFailure?: { readonly error: unknown };
  readonly tools: Map<string, Promise<ToolOperation>>;
}

const ACTIVE_GENERATION = createContextKey("agent.tracing.ai-sdk.generation");
const METADATA_ONLY = { emit: true, recordInputs: false, recordOutputs: false };
const ABANDONED = { outcome: "abandoned" } as const;

function aiSdkOpenTelemetry(provider: (() => TracerProvider) | undefined) {
  let starting: Operation | undefined;
  let suppressNewSpans = false;

  function startSpan(name: string, options?: SpanOptions, host?: Context): Span {
    const operation = starting;
    if (operation === undefined)
      return suppressNewSpans || provider === undefined
        ? trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
        : provider().getTracer("gen_ai").startSpan(name, options, host);
    const span = trace.wrapSpanContext({
      ...operation.reference,
      traceState:
        operation.reference.tracestate === undefined
          ? undefined
          : createTraceState(operation.reference.tracestate),
    });
    let failed = false;
    span.setAttributes = (attrs) => {
      operation.attributes(attrs);
      return span;
    };
    span.setAttribute = (k, v) => span.setAttributes({ [k]: v });
    span.isRecording = () =>
      !operation.finished && operation.capture.emit && (operation.reference.traceFlags & 1) !== 0;
    span.recordException = (error) => {
      failed = true;
      operation.recordError(error);
    };
    span.setStatus = (status) => {
      if (status.code === SpanStatusCode.ERROR && !failed) {
        failed = true;
        operation.recordError(undefined);
      }
      return span;
    };
    if (options?.attributes !== undefined) span.setAttributes(options.attributes);
    return span;
  }

  function startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    optionsOrFn: SpanOptions | F,
    hostOrFn?: Context | F,
    callback?: F,
  ): ReturnType<F> {
    const options = typeof optionsOrFn === "function" ? undefined : optionsOrFn;
    const fn =
      typeof optionsOrFn === "function"
        ? optionsOrFn
        : typeof hostOrFn === "function"
          ? hostOrFn
          : callback!;
    const host = typeof hostOrFn === "object" ? hostOrFn : context.active();
    const span = startSpan(name, options, host);
    return context.with(trace.setSpan(host, span), () => fn(span)) as ReturnType<F>;
  }

  const telemetry = new OpenTelemetry({
    tracer: { startSpan, startActiveSpan } as Tracer,
  });
  return {
    telemetry,
    withoutNewSpans(execute: () => void) {
      const prev = suppressNewSpans;
      suppressNewSpans = true;
      try {
        execute();
      } finally {
        suppressNewSpans = prev;
      }
    },
    instrument(operation: Operation, execute: () => void) {
      const prev = starting;
      starting = operation;
      try {
        operation.run(execute);
      } finally {
        starting = prev;
      }
    },
  };
}

/** Reuses the run's telemetry for SDK turns and initializes the default OTel provider when needed. */
export function aiSdkTelemetry(run: AgentRun, options: AiSdkTelemetryOptions = {}): Telemetry {
  const backend = runTelemetry.get(run);
  const provider = trace.getTracerProvider();
  if (
    backend?.usesGlobalProvider &&
    provider instanceof ProxyTracerProvider &&
    provider.getDelegateTracer("agent.tracing") === undefined
  )
    registerOTel({ serviceName: "agent-runs", instrumentations: [] });
  const native = aiSdkOpenTelemetry(
    backend === undefined ? undefined : telemetryTracerProviders.get(backend.telemetry),
  );
  const generations = new Map<string, Generation>();

  const activeGeneration = () =>
    context.active().getValue(ACTIVE_GENERATION) as ActiveGeneration | undefined;
  const turnOverrides = (callId: string) =>
    typeof options.turn === "function" ? options.turn({ callId }) : options.turn;

  const emitsNativeSpans = (callId: string): boolean =>
    turnOverrides(callId)?.capture?.emit !== false &&
    activeGeneration()?.operation.capture.emit !== false &&
    backend?.telemetry.active()?.capture.emit !== false &&
    currentCapture()?.emit !== false &&
    currentAgentHandoff()?.capture.emit !== false;

  const executeInGeneration = <T>(
    state: Generation,
    operation: Operation,
    execute: () => T,
    toolCallId?: string,
  ): T =>
    operation.run(() =>
      context.with(
        context.active().setValue(ACTIVE_GENERATION, {
          identity: state.identity,
          operation,
          toolCallId,
        } satisfies ActiveGeneration),
        execute,
      ),
    );

  async function closeStep(state: Generation, failure?: unknown) {
    const result =
      failure === undefined ? ABANDONED : { outcome: "abandoned", failed: true, error: failure };
    const model = await state.model;
    if (state.modelFailure === undefined) await model?.complete(result);
    else await model?.fail(state.modelFailure.error);
    for (const tool of state.tools.values()) await (await tool).complete(result);
    state.model = undefined;
    state.modelFailure = undefined;
    state.tools.clear();
    const attempt = await state.attempt;
    state.attempt = undefined;
    if (failure === undefined) await attempt?.complete();
    else await attempt?.fail(failure);
  }

  async function finish(
    callId: string,
    end: (turn: TurnOperation) => Promise<void>,
    failure?: unknown,
  ) {
    const state = generations.get(callId);
    generations.delete(callId);
    if (state === undefined) return;
    await closeStep(state, failure);
    await end(await state.turn);
  }

  const nt = native.telemetry;
  return {
    onObjectStepStart: nt.onObjectStepStart.bind(nt),
    onObjectStepEnd: nt.onObjectStepEnd.bind(nt),
    onEmbedStart: nt.onEmbedStart.bind(nt),
    onEmbedEnd: nt.onEmbedEnd.bind(nt),
    onRerankStart: nt.onRerankStart.bind(nt),
    onRerankEnd: nt.onRerankEnd.bind(nt),
    experimental_onDecideStart(event) {
      if (emitsNativeSpans(event.callId)) nt.experimental_onDecideStart(event);
    },
    experimental_onDecideEnd: nt.experimental_onDecideEnd.bind(nt),
    experimental_onDecisionModelCallStart: nt.experimental_onDecisionModelCallStart.bind(nt),
    experimental_onDecisionModelCallEnd: nt.experimental_onDecisionModelCallEnd.bind(nt),
    experimental_onStreamTranscriptionStart(event) {
      if (emitsNativeSpans(event.callId))
        nt.experimental_onStreamTranscriptionStart({
          ...event,
          recordInputs: false,
          recordOutputs: false,
        });
    },
    experimental_onStreamTranscriptionEnd: nt.experimental_onStreamTranscriptionEnd.bind(nt),
    async onStart(event: Event<"onStart">) {
      if (!["ai.generateText", "ai.streamText", "ai.harness"].includes(event.operationId)) {
        if (emitsNativeSpans(event.callId))
          nt.onStart({ ...event, recordInputs: false, recordOutputs: false });
        return;
      }
      const inherited = activeGeneration();
      const active = backend?.telemetry.active();
      const overrides = turnOverrides(event.callId);
      const identity: RunIdentity = {
        conversationId:
          overrides?.identity?.conversationId ?? inherited?.identity.conversationId ?? event.callId,
        runId: overrides?.identity?.runId ?? event.callId,
        turnId: overrides?.identity?.turnId ?? event.callId,
      };
      const owner = inherited?.operation.reference ?? active?.reference;
      const host = backend?.telemetry.activeSpan?.();
      const parent =
        owner === undefined || host?.traceId === owner.traceId ? (host ?? owner) : owner;
      const capture = intersectCapture(
        intersectCapture(
          intersectCapture(overrides?.capture ?? METADATA_ONLY, inherited?.operation.capture),
          active?.capture,
        ),
        {
          emit: true,
          recordInputs: event.recordInputs !== false,
          recordOutputs: event.recordOutputs !== false,
        },
      );
      const state: Generation = {
        identity,
        tools: new Map(),
        turn: run.turn({
          sequence: 0,
          agentName: event.functionId,
          framework: { name: "ai-sdk", version: event.aiVersion },
          context: context.active(),
          parent,
          lineage: inherited && {
            parentRunId: inherited.identity.runId,
            parentCallId: inherited.toolCallId,
            agentName: overrides?.agentName ?? event.functionId,
          },
          ...overrides,
          identity,
          capture,
        }),
      };
      generations.set(event.callId, state);
      native.instrument(await state.turn, () =>
        nt.onStart({ ...event, recordInputs: false, recordOutputs: false }),
      );
    },
    async onStepStart(event: Event<"onStepStart">) {
      const state = generations.get(event.callId);
      if (state === undefined) return;
      await closeStep(state);
      state.attempt = (await state.turn).attempt({ stepIndex: event.stepNumber, attempt: 0 });
      native.instrument(await state.attempt, () => nt.onStepStart(event));
    },
    async onLanguageModelCallStart(event: Event<"onLanguageModelCallStart">) {
      const state = generations.get(event.callId);
      const attempt = await state?.attempt;
      if (state === undefined || attempt === undefined) return;
      await (await state.model)?.fail(state.modelFailure?.error);
      state.modelFailure = undefined;
      state.model = attempt.modelCall({
        provider: event.provider,
        modelId: event.modelId,
        messages: event.messages,
        instructions: event.instructions,
        tools: event.tools,
      });
      native.instrument(await state.model, () => nt.onLanguageModelCallStart(event));
    },
    async executeLanguageModelCall(event) {
      const state = generations.get(event.callId);
      const model = await state?.model;
      if (state === undefined || model === undefined || model.finished) return event.execute();
      try {
        return await nt.executeLanguageModelCall({
          ...event,
          execute: () => executeInGeneration(state, model, event.execute),
        });
      } catch (error) {
        state.modelFailure = { error };
        throw error;
      }
    },
    async onLanguageModelCallEnd(event: Event<"onLanguageModelCallEnd">) {
      const state = generations.get(event.callId);
      const model = await state?.model;
      if (state === undefined || model === undefined) return;
      native.withoutNewSpans(() => nt.onLanguageModelCallEnd(event));
      state.model = undefined;
      state.modelFailure = undefined;
      await model.complete({
        outcome: "completed",
        result: {
          finishReason: event.finishReason,
          usage: modelUsage(event.usage),
          responseId: event.responseId,
          responseModelId: event.modelId,
          content: modelContent(event.content),
        },
      });
    },
    async onToolExecutionStart(event: Event<"onToolExecutionStart">) {
      const state = generations.get(event.callId);
      const attempt = await state?.attempt;
      if (state === undefined || attempt === undefined) return;
      const call = event.toolCall;
      const toolPromise = attempt.tool({
        callId: call.toolCallId,
        name: call.toolName,
        arguments: call.input,
      });
      state.tools.set(call.toolCallId, toolPromise);
      native.instrument(await toolPromise, () => nt.onToolExecutionStart(event));
    },
    async executeTool(event) {
      const state = generations.get(event.callId);
      const tool = await state?.tools.get(event.toolCallId);
      if (state === undefined || tool === undefined || tool.finished) return event.execute();
      return nt.executeTool({
        ...event,
        execute: () => executeInGeneration(state, tool, event.execute, event.toolCallId),
      });
    },
    async onToolExecutionEnd(event: Event<"onToolExecutionEnd">) {
      const state = generations.get(event.callId);
      const tool = await state?.tools.get(event.toolCall.toolCallId);
      if (state === undefined || tool === undefined) return;
      nt.onToolExecutionEnd(event);
      state.tools.delete(event.toolCall.toolCallId);
      const output = event.toolOutput;
      await tool.complete(
        output.type === "tool-error"
          ? {
              outcome: "failed",
              errorType: output.error instanceof Error ? output.error.name : "tool_error",
              error: output.error,
            }
          : { outcome: "completed", output: "output" in output ? output.output : undefined },
      );
    },
    async onStepEnd(event: Event<"onStepEnd">) {
      const state = generations.get(event.callId);
      nt.onStepEnd(event);
      if (state !== undefined) await closeStep(state);
    },
    async onEnd(event: Event<"onEnd">) {
      nt.onEnd("totalUsage" in event ? { ...event, usage: event.totalUsage } : event);
      await finish(event.callId, (turn) =>
        turn.complete({
          outcome: "completed",
          usage: "totalUsage" in event ? modelUsage(event.totalUsage) : undefined,
        }),
      );
    },
    async onAbort(event: Event<"onAbort">) {
      nt.onAbort(event);
      await finish(event.callId, (turn) => turn.complete({ outcome: "cancelled" }));
    },
    async onError(value: unknown) {
      nt.onError(value);
      const { callId, error } =
        value !== null && typeof value === "object" && "callId" in value && "error" in value
          ? (value as { callId: string; error: unknown })
          : { callId: undefined, error: value };
      if (callId !== undefined) await finish(callId, (turn) => turn.fail(error), error);
    },
  };
}
