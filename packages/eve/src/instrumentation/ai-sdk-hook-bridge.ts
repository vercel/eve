import type { Telemetry } from "ai";
import { modelContent, modelUsage } from "#compiled/@vercel/agent-runs/ai-sdk.js";
import { structuralProviderMetadata } from "#instrumentation/content.js";
import {
  attemptIdempotencyKey,
  modelCallIdempotencyKey,
  toolCallIdempotencyKey,
  type InstrumentationCallRequestedEvent,
  type InstrumentationContextRunner,
  type InstrumentationHooks,
  type InstrumentationModelCallStartedEvent,
  type InstrumentationOperationRef,
  type InstrumentationScope,
} from "#instrumentation/lifecycle.js";

const directRunInContext: InstrumentationContextRunner = (_operation, execute) => execute();

export function createAiSdkHookBridge(
  scope: InstrumentationScope,
  hooks: InstrumentationHooks,
  runInContext: InstrumentationContextRunner = directRunInContext,
  runtimeContext?: Readonly<Record<string, unknown>>,
  isFrameworkTool?: (name: string) => boolean,
  unfilteredProviderMetadata?: (callId: string) => Readonly<Record<string, unknown>> | undefined,
): Telemetry {
  const capturesInputs = hooks.capturesInputs ?? hooks.capturesContent;
  const capturesOutputs = hooks.capturesOutputs ?? hooks.capturesContent;
  const frozenRuntimeCtx =
    runtimeContext !== undefined && Object.keys(runtimeContext).length > 0
      ? Object.freeze({ ...runtimeContext })
      : undefined;
  const modelCallIndexes = new Map<number, number>();
  const modelCallStarts = new Map<
    string,
    { readonly event: InstrumentationModelCallStartedEvent; readonly stepNumber: number }
  >();
  const modelKeys = new Map<string, string>();
  const toolKeys = new Map<string, string>();
  const toolCalls = new Map<string, InstrumentationCallRequestedEvent>();
  let operation: InstrumentationOperationRef | undefined;
  let stepNumber: number | undefined;
  let started = false;

  const nextModelKey = (step: number): string => {
    const idx = modelCallIndexes.get(step) ?? 0;
    modelCallIndexes.set(step, idx + 1);
    return modelCallIdempotencyKey(scope, step, idx);
  };

  async function failOpen(error: unknown): Promise<void> {
    const pending = [...modelKeys.values()].map((idempotencyKey) =>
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
    modelKeys.clear();
    modelCallStarts.clear();
    toolKeys.clear();
    toolCalls.clear();
    await Promise.all(pending);
  }

  return {
    onStart(e) {
      operation = Object.freeze({
        modelId: e.modelId,
        operationId: e.operationId,
        provider: e.provider,
      });
    },
    async onStepStart(e) {
      stepNumber = e.stepNumber;
      if (!started && operation !== undefined) {
        started = true;
        await hooks.publish(
          Object.freeze({
            idempotencyKey: attemptIdempotencyKey(scope),
            operation,
            runtimeContext: frozenRuntimeCtx,
            scope,
            type: "model.started",
          }),
        );
      }
    },
    async onLanguageModelCallStart(e) {
      const step = stepNumber ?? 0;
      const idempotencyKey = nextModelKey(step);
      modelKeys.set(e.callId, idempotencyKey);
      const ev: InstrumentationModelCallStartedEvent = Object.freeze({
        idempotencyKey,
        input: capturesInputs
          ? Object.freeze({
              instructions: e.instructions,
              messages: Object.freeze([...e.messages]),
              tools: e.tools === undefined ? undefined : Object.freeze([...e.tools]),
            })
          : undefined,
        model: Object.freeze({ modelId: e.modelId, provider: e.provider }),
        runtimeContext: frozenRuntimeCtx,
        scope,
        type: "model.call.started",
      });
      modelCallStarts.set(e.callId, { event: ev, stepNumber: step });
      await hooks.publish(ev);
    },
    async executeLanguageModelCall({ callId, execute }) {
      let key = modelKeys.get(callId);
      if (key === undefined) {
        const prev = modelCallStarts.get(callId);
        if (prev === undefined) return execute();
        key = nextModelKey(prev.stepNumber);
        modelKeys.set(callId, key);
        await hooks.publish(Object.freeze({ ...prev.event, idempotencyKey: key }));
      }
      try {
        return await runInContext({ idempotencyKey: key, scope, type: "model.call" }, execute);
      } catch (error) {
        if (modelKeys.get(callId) === key) modelKeys.delete(callId);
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
    async onLanguageModelCallEnd(e) {
      const unfiltered = unfilteredProviderMetadata?.(e.callId);
      const key = modelKeys.get(e.callId);
      if (key === undefined) return;
      modelKeys.delete(e.callId);
      modelCallStarts.delete(e.callId);
      const pm = e.providerMetadata ?? unfiltered;
      await hooks.publish(
        Object.freeze({
          outcome: "completed" as const,
          content: capturesOutputs
            ? Object.freeze(modelContent(e.content).map((part) => Object.freeze(part)))
            : undefined,
          providerMetadata:
            pm === undefined ? undefined : capturesOutputs ? pm : structuralProviderMetadata(pm),
          finishReason: e.finishReason,
          idempotencyKey: key,
          responseModelId: e.modelId,
          responseId: e.responseId,
          scope,
          type: "model.call.settled" as const,
          usage: Object.freeze(modelUsage(e.usage)),
        }),
      );
    },
    onToolExecutionStart(e) {
      const id = e.toolCall.toolCallId;
      const key = toolCallIdempotencyKey(scope, id, stepNumber ?? 0);
      toolKeys.set(id, key);
      toolCalls.set(
        id,
        Object.freeze({
          capability: { kind: "tool" as const, name: e.toolCall.toolName },
          callId: id,
          frameworkTool: isFrameworkTool?.(e.toolCall.toolName) === true,
          idempotencyKey: key,
          input: capturesInputs ? e.toolCall.input : undefined,
          scope,
          toolName: e.toolCall.toolName,
          startedAtMs: Date.now(),
          type: "call.requested" as const,
        }),
      );
    },
    executeTool({ toolCallId, execute }) {
      const req = toolCalls.get(toolCallId);
      return req === undefined ? execute() : runInContext({ ...req, type: "tool.call" }, execute);
    },
    onToolExecutionEnd(e) {
      const id = e.toolCall.toolCallId;
      toolKeys.delete(id);
      toolCalls.delete(id);
    },
    onAbort: (e) => failOpen(e.reason),
    onError: (e) => failOpen((e as { readonly error: unknown }).error),
  };
}
