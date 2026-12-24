import type { Telemetry } from "ai";

import type {
  InstrumentationScope,
  InstrumentationModelStartedEvent,
  InstrumentationContextRunner,
  InstrumentationHooks,
  InstrumentationModelCallCompletedEvent,
  InstrumentationModelCallStartedEvent,
  InstrumentationOperationRef,
  InstrumentationProviderToolCall,
  InstrumentationCallRequestedEvent,
} from "#instrumentation/lifecycle.js";
import { isObject } from "#shared/guards.js";
import {
  attemptIdempotencyKey,
  modelCallIdempotencyKey,
  toolCallIdempotencyKey,
} from "#instrumentation/lifecycle.js";
import { extractProviderCosts } from "#shared/provider-cost.js";
import { structuralProviderMetadata } from "#instrumentation/content-policy.js";
import { modelContent, modelUsage } from "@vercel/agent-runs/ai-sdk";

type TelemetryEvent<TKey extends keyof Telemetry & `on${string}`> = Parameters<
  NonNullable<Telemetry[TKey]>
>[0];

interface AttemptState {
  readonly capturesInputs: boolean;
  readonly capturesOutputs: boolean;
  readonly modelCallIndexes: Map<number, number>;
  readonly modelCallStartEvents: Map<string, ModelCallStartState>;
  readonly modelKeys: Map<string, string>;
  readonly runtimeContext?: Readonly<Record<string, unknown>>;
  readonly scope: InstrumentationScope;
  readonly toolKeys: Map<string, string>;
  readonly toolCalls: Map<string, InstrumentationCallRequestedEvent>;
  readonly isFrameworkTool?: (name: string) => boolean;
  operation?: InstrumentationOperationRef;
  stepNumber?: number;
  started?: boolean;
}

interface ModelCallStartState {
  readonly event: InstrumentationModelCallStartedEvent;
  readonly stepNumber: number;
}

export interface UnfilteredModelCallStart {
  readonly instructions?: unknown;
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
}

export interface UnfilteredModelCallEnd {
  readonly content?: readonly unknown[];
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface UnfilteredModelCallPayloads {
  readonly callStart?: (callId: string) => UnfilteredModelCallStart | undefined;
  readonly callEnd?: (callId: string) => UnfilteredModelCallEnd | undefined;
}

export function createAiSdkHookBridge(
  scope: InstrumentationScope,
  hooks: InstrumentationHooks,
  runInContext: InstrumentationContextRunner = directRunInContext,
  runtimeContext?: Readonly<Record<string, unknown>>,
  isFrameworkTool?: (name: string) => boolean,
  unfilteredPayloads?: UnfilteredModelCallPayloads,
): Telemetry {
  const state: AttemptState = {
    capturesInputs: hooks.capturesInputs ?? hooks.capturesContent,
    capturesOutputs: hooks.capturesOutputs ?? hooks.capturesContent,
    modelCallIndexes: new Map(),
    modelCallStartEvents: new Map(),
    modelKeys: new Map(),
    runtimeContext:
      runtimeContext !== undefined && Object.keys(runtimeContext).length > 0
        ? Object.freeze({ ...runtimeContext })
        : undefined,
    scope,
    toolKeys: new Map(),
    toolCalls: new Map(),
    isFrameworkTool,
  };
  const nextModelCallKey = (stepNumber: number): string => {
    const callIndex = state.modelCallIndexes.get(stepNumber) ?? 0;
    state.modelCallIndexes.set(stepNumber, callIndex + 1);
    return modelCallIdempotencyKey(state.scope, stepNumber, callIndex);
  };

  return {
    onStart(event) {
      state.operation = Object.freeze({
        modelId: event.modelId,
        operationId: event.operationId,
        provider: event.provider,
      });
    },
    async onStepStart(event) {
      state.stepNumber = event.stepNumber;
      const started = state.started ? undefined : toModelStarted(state);
      if (started !== undefined) {
        state.started = true;
        await hooks.publish(started);
      }
    },
    async onLanguageModelCallStart(event) {
      const unfiltered = unfilteredPayloads?.callStart?.(event.callId);
      const stepNumber = state.stepNumber ?? 0;
      const key = nextModelCallKey(stepNumber);
      state.modelKeys.set(event.callId, key);
      const started = toModelCallStarted(state, key, event, unfiltered);
      state.modelCallStartEvents.set(event.callId, { event: started, stepNumber });
      await hooks.publish(started);
    },
    async executeLanguageModelCall({ callId, execute }) {
      let key = state.modelKeys.get(callId);
      if (key === undefined) {
        const previousStart = state.modelCallStartEvents.get(callId);
        if (previousStart === undefined) return execute();
        key = nextModelCallKey(previousStart.stepNumber);
        state.modelKeys.set(callId, key);
        await hooks.publish(Object.freeze({ ...previousStart.event, idempotencyKey: key }));
      }
      try {
        return await runInContext({ idempotencyKey: key, scope, type: "model.call" }, execute);
      } catch (error) {
        if (state.modelKeys.get(callId) === key) state.modelKeys.delete(callId);
        await hooks.publish(
          Object.freeze({
            outcome: "failed" as const,
            error,
            idempotencyKey: key,
            scope,
            type: "model.call.settled",
          }),
        );
        throw error;
      }
    },
    async onLanguageModelCallEnd(event) {
      const unfiltered = unfilteredPayloads?.callEnd?.(event.callId);
      const key = state.modelKeys.get(event.callId);
      if (key === undefined) return;
      state.modelKeys.delete(event.callId);
      state.modelCallStartEvents.delete(event.callId);
      const completed = toModelCallCompleted(
        state,
        key,
        event,
        unfiltered?.content ?? event.content,
        unfiltered?.providerMetadata ?? event.providerMetadata,
      );
      await hooks.publish(completed);
    },
    onToolExecutionStart(event) {
      const key = toolCallIdempotencyKey(
        state.scope,
        event.toolCall.toolCallId,
        state.stepNumber ?? 0,
      );
      state.toolKeys.set(event.toolCall.toolCallId, key);
      const started = toToolCallStarted(state, key, event);
      state.toolCalls.set(event.toolCall.toolCallId, started);
    },
    executeTool({ toolCallId, execute }) {
      const started = state.toolCalls.get(toolCallId);
      return started === undefined
        ? execute()
        : runInContext({ ...started, type: "tool.call" }, execute);
    },
    onToolExecutionEnd(event) {
      const toolCallId = event.toolCall.toolCallId;
      const key = state.toolKeys.get(toolCallId);
      if (key === undefined) return;
      state.toolKeys.delete(toolCallId);
      state.toolCalls.delete(toolCallId);
    },
    async onAbort(event) {
      await failOpenOperations(event.reason);
    },
    async onError(event) {
      await failOpenOperations((event as { readonly error: unknown }).error);
    },
  };

  async function failOpenOperations(error: unknown): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const idempotencyKey of state.modelKeys.values()) {
      pending.push(
        hooks.publish(
          Object.freeze({
            outcome: "failed" as const,
            error,
            idempotencyKey,
            scope,
            type: "model.call.settled",
          }),
        ),
      );
    }
    state.modelKeys.clear();
    state.modelCallStartEvents.clear();
    state.toolKeys.clear();
    state.toolCalls.clear();
    await Promise.all(pending);
  }
}

const directRunInContext: InstrumentationContextRunner = (_operation, execute) => execute();

function toModelStarted(state: AttemptState): InstrumentationModelStartedEvent | undefined {
  if (state.operation === undefined || state.stepNumber === undefined) return undefined;
  return Object.freeze({
    idempotencyKey: attemptIdempotencyKey(state.scope),
    operation: state.operation,
    runtimeContext: state.runtimeContext,
    scope: state.scope,
    type: "model.started",
  });
}

function toModelCallStarted(
  state: AttemptState,
  idempotencyKey: string,
  source: TelemetryEvent<"onLanguageModelCallStart">,
  unfiltered?: UnfilteredModelCallStart,
): InstrumentationModelCallStartedEvent {
  const instructions = unfiltered !== undefined ? unfiltered.instructions : source.instructions;
  const messages = unfiltered !== undefined ? unfiltered.messages : source.messages;
  const tools = unfiltered !== undefined ? unfiltered.tools : source.tools;
  return Object.freeze({
    idempotencyKey,
    input: state.capturesInputs
      ? Object.freeze({
          instructions,
          messages: Object.freeze([...messages]),
          tools: tools === undefined ? undefined : Object.freeze([...tools]),
        })
      : undefined,
    model: Object.freeze({ modelId: source.modelId, provider: source.provider }),
    runtimeContext: state.runtimeContext,
    scope: state.scope,
    type: "model.call.started",
  });
}

function extractTimeToFirstResponseMs(
  operationId: string | undefined,
  source: TelemetryEvent<"onLanguageModelCallEnd">,
): number | undefined {
  const perf = (
    source as {
      readonly performance?: {
        readonly responseTimeMs?: unknown;
        readonly timeToFirstOutputMs?: unknown;
      };
    }
  ).performance;
  if (perf === undefined) return undefined;
  const raw =
    operationId === "ai.streamText"
      ? perf.timeToFirstOutputMs
      : operationId === "ai.generateText"
        ? perf.responseTimeMs
        : undefined;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function extractProviderToolCalls(
  content: readonly unknown[],
): readonly InstrumentationProviderToolCall[] | undefined {
  const seen = new Map<string, InstrumentationProviderToolCall>();
  for (const part of content) {
    if (!isObject(part) || part.providerExecuted !== true) continue;
    const type = part.type;
    if (type !== "tool-call" && type !== "tool-result" && type !== "tool-error") continue;
    const callId = part.toolCallId;
    const toolName = part.toolName;
    if (typeof callId !== "string" || typeof toolName !== "string") continue;
    if (!seen.has(callId)) seen.set(callId, Object.freeze({ callId, toolName }));
  }
  return seen.size > 0 ? Object.freeze([...seen.values()]) : undefined;
}

function toModelCallCompleted(
  state: AttemptState,
  idempotencyKey: string,
  source: TelemetryEvent<"onLanguageModelCallEnd">,
  content: readonly unknown[],
  providerMetadata: Readonly<Record<string, unknown>> | undefined,
): InstrumentationModelCallCompletedEvent {
  const providerToolCalls = extractProviderToolCalls(content);
  const timeToFirstResponseMs = extractTimeToFirstResponseMs(state.operation?.operationId, source);
  return Object.freeze({
    outcome: "completed",
    content: state.capturesOutputs
      ? Object.freeze(modelContent(content).map((part) => Object.freeze(part)))
      : undefined,
    providerMetadata:
      providerMetadata === undefined
        ? undefined
        : state.capturesOutputs
          ? providerMetadata
          : structuralProviderMetadata(providerMetadata),
    ...(providerToolCalls !== undefined && { providerToolCalls }),
    finishReason: source.finishReason,
    idempotencyKey,
    responseModelId: source.modelId,
    responseId: source.responseId,
    scope: state.scope,
    ...(timeToFirstResponseMs !== undefined && { timeToFirstResponseMs }),
    type: "model.call.settled",
    usage: Object.freeze({
      ...modelUsage(source.usage),
      ...extractProviderCosts(providerMetadata),
    }),
  });
}

function toToolCallStarted(
  state: AttemptState,
  idempotencyKey: string,
  source: TelemetryEvent<"onToolExecutionStart">,
): InstrumentationCallRequestedEvent {
  return Object.freeze({
    capability: { kind: "tool" as const, name: source.toolCall.toolName },
    callId: source.toolCall.toolCallId,
    frameworkTool: state.isFrameworkTool?.(source.toolCall.toolName) === true,
    idempotencyKey,
    input: state.capturesInputs ? source.toolCall.input : undefined,
    scope: state.scope,
    toolName: source.toolCall.toolName,
    startedAtMs: Date.now(),
    type: "call.requested",
  });
}
