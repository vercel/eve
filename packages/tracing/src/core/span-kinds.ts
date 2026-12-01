import { withoutDeclinedContent } from "./content-policy.js";
import type {
  AttributeValue,
  Attributes,
  CaptureDecision,
  ContentSerializer,
  FrameworkIdentity,
  ModelResult,
  PreparedSpan,
  RunIdentity,
  ScopeData,
  ScopeIdentity,
  ScopeRecord,
  ScopeTerminal,
  Usage,
} from "./types.js";
import type { TraceOperation } from "./scopes.js";

/** Span attribute names that usage cost and token counts are recorded under. */
export const USAGE_FIELDS = {
  costUsd: "agent.usage.cost_usd",
  inputTokens: "agent.usage.input_tokens",
  outputTokens: "agent.usage.output_tokens",
  cacheReadTokens: "agent.usage.cache_read_tokens",
  cacheWriteTokens: "agent.usage.cache_write_tokens",
} as const;

/** Returns the invocation span name for an agent: `invoke_agent <name>`, or `invoke_agent` when the agent is anonymous. */
export const invocationName = (name?: string) =>
  name === undefined ? "invoke_agent" : `invoke_agent ${name}`;

export function applyAttributes(
  span: { setAttribute(key: string, value: Exclude<Attributes[string], undefined>): unknown },
  attributes: Attributes,
): void {
  for (const [key, value] of Object.entries(attributes))
    if (value !== undefined) span.setAttribute(key, value);
}

const identityAttributes = (
  identity: Pick<RunIdentity, "runId" | "conversationId">,
): Attributes => ({
  "agent.run.id": identity.runId,
  "agent.trace.schema.version": 4,
  "gen_ai.conversation.id": identity.conversationId,
});

const namingAttributes = (name: string, operation = name): Attributes => ({
  "operation.name": operation,
  "resource.name": name,
});

const frameworkAttributes = (framework?: FrameworkIdentity): Attributes => ({
  "agent.framework.name": framework?.name || undefined,
  "agent.framework.version": framework?.version || undefined,
});

const agentAttributes = (identity: ScopeIdentity): Attributes => ({
  "agent.name": identity.agentName,
  "gen_ai.agent.name": identity.agentName,
});

const channelAttributes = (
  channel: { readonly kind?: string; readonly origin?: string } | undefined,
): Attributes => ({
  "agent.channel.kind": channel?.kind,
  "agent.session.origin": channel?.origin,
});

export const usageAttributes = (usage: Usage, genAi = false): Attributes =>
  genAi
    ? {
        [USAGE_FIELDS.costUsd]: usage.costUsd,
        "gen_ai.usage.input_tokens": usage.inputTokens,
        "gen_ai.usage.output_tokens": usage.outputTokens,
        "gen_ai.usage.cache_read.input_tokens": usage.inputTokenDetails?.cacheReadTokens,
        "gen_ai.usage.cache_write.input_tokens": usage.inputTokenDetails?.cacheWriteTokens,
      }
    : {
        [USAGE_FIELDS.costUsd]: usage.costUsd,
        [USAGE_FIELDS.inputTokens]: usage.inputTokens,
        [USAGE_FIELDS.outputTokens]: usage.outputTokens,
        [USAGE_FIELDS.cacheReadTokens]: usage.inputTokenDetails?.cacheReadTokens,
        [USAGE_FIELDS.cacheWriteTokens]: usage.inputTokenDetails?.cacheWriteTokens,
      };

const isPrimitive = (v: unknown): v is string | number | boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export function runtimeContextAttributes(
  input: Readonly<Record<string, unknown>> | undefined,
): Attributes {
  const attributes: Record<string, Exclude<Attributes[string], undefined>> = {};
  const seen = new WeakSet<object>();
  let remaining = 256;
  function visit(key: string, value: unknown, depth: number): void {
    if (remaining <= 0 || depth > 8 || value == null) return;
    if (isPrimitive(value)) {
      attributes[key] = value;
      remaining -= 1;
    } else if (Array.isArray(value)) {
      if (
        value.length <= 256 &&
        value.every(isPrimitive) &&
        new Set(value.map((item) => typeof item)).size === 1
      ) {
        attributes[key] = value as AttributeValue;
        remaining -= 1;
      }
    } else if (typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      for (const part of Object.keys(value)) {
        if (remaining <= 0) break;
        visit(`${key}.${part}`, Reflect.get(value, part), depth + 1);
      }
      seen.delete(value);
    }
  }
  if (input !== undefined) visit("ai.settings.context", input, 0);
  return attributes;
}

interface KindContext {
  identity: ScopeIdentity;
  attributes: Attributes;
  attempt: { turnId: string; index: number; attempt: number };
  capture: CaptureDecision;
  serializer: ContentSerializer;
}

interface CompletionContext {
  capture: CaptureDecision;
  serializer: ContentSerializer;
  outcome: string;
  startTimeMs: number;
}

type Kind<K extends ScopeData["type"]> = {
  parents: readonly ScopeData["type"][];
  prepare(
    data: Extract<ScopeData, { type: K }>,
    ctx: KindContext,
  ): Pick<PreparedSpan, "name" | "kind" | "attributes">;
  complete?(
    span: TraceOperation,
    data: Extract<ScopeData, { type: K }>,
    result: ScopeTerminal,
    ctx: CompletionContext,
  ): void;
  redact?(data: Extract<ScopeData, { type: K }>, capture: CaptureDecision): ScopeData;
};

const attemptAttrs = (ctx: KindContext): Attributes => ({
  "agent.turn.id": ctx.attempt.turnId,
  "agent.step.index": ctx.attempt.index,
  "agent.step.attempt": ctx.attempt.attempt,
});

const permitted = (
  attrs: Attributes | undefined,
  capture: CaptureDecision,
): Attributes | undefined =>
  (withoutDeclinedContent(attrs ?? {}, capture) ?? attrs) as Attributes | undefined;

const kinds: { [K in ScopeData["type"]]: Kind<K> } = {
  activation: {
    parents: [],
    prepare({ options }, ctx) {
      const name = invocationName(ctx.identity.agentName);
      return {
        name,
        attributes: {
          ...ctx.attributes,
          ...frameworkAttributes(ctx.identity.framework),
          ...namingAttributes(name, "invoke_agent"),
          ...channelAttributes(options.channel),
          ...agentAttributes(ctx.identity),
          "gen_ai.operation.name": "invoke_agent",
          "agent.turn.id": ctx.identity.turnId,
          "agent.turn.sequence": options.sequence,
          "agent.run.type": options.subagent ? "subagent" : "session",
          "agent.parent_call.id": options.parentCallId,
          "agent.parent_run.id": options.parentRunId,
          "agent.subagent.name": options.subagentName,
          "agent.trace.content.input": ctx.capture.recordInputs,
          "agent.trace.content.output": ctx.capture.recordOutputs,
          ...permitted(options.attributes, ctx.capture),
        },
      };
    },
    complete(span, _data, result, ctx) {
      span.addEvent("turn.started", undefined, ctx.startTimeMs);
      if (result.outcomeUnknown !== true || result.failed === true)
        span.addEvent(`turn.${ctx.outcome}`, undefined, result.endTimeMs);
    },
    redact: (data, capture) => ({
      ...data,
      options: { ...data.options, attributes: permitted(data.options.attributes, capture) },
    }),
  },
  step: {
    parents: ["activation"],
    prepare({ options }, ctx) {
      const known = options.channel?.kind !== "unknown";
      return {
        name: "agent.step",
        attributes: {
          ...ctx.attributes,
          ...frameworkAttributes(ctx.identity.framework),
          ...attemptAttrs(ctx),
          ...namingAttributes("agent.step", "workflow"),
          "gen_ai.operation.name": "workflow",
          "agent.name": ctx.identity.agentName,
          ...channelAttributes(known ? options.channel : undefined),
          ...runtimeContextAttributes(options.runtimeContext),
        },
      };
    },
    complete: (span, _data, result) =>
      span.addEvent(result.failed ? "step.failed" : "step.completed", undefined, result.endTimeMs),
  },
  model: {
    parents: ["step", "activation"],
    prepare({ options }, ctx) {
      const name = `chat ${options.modelId}`;
      const recordIn = ctx.capture.recordInputs;
      const inputMessages =
        recordIn && options.messages !== undefined
          ? ctx.serializer.inputMessages(options.messages)
          : undefined;
      return {
        name,
        kind: "CLIENT",
        attributes: {
          ...ctx.attributes,
          ...namingAttributes(name, "chat"),
          "gen_ai.agent.name": ctx.identity.agentName,
          "gen_ai.operation.name": "chat",
          "agent.turn.id": ctx.identity.turnId,
          "gen_ai.provider.name": options.provider,
          "gen_ai.request.model": options.modelId,
          ...runtimeContextAttributes(options.runtimeContext),
          ...(recordIn && options.messages !== undefined
            ? {
                "gen_ai.input.messages": inputMessages?.json,
                "agent.input.messages.omitted": inputMessages?.omitted || undefined,
                "gen_ai.system_instructions": ctx.serializer.instructions(options.instructions),
              }
            : undefined),
          "gen_ai.tool.definitions": recordIn
            ? ctx.serializer.toolDefinitions(options.tools)
            : undefined,
        },
      };
    },
    complete(span, _data, result, ctx) {
      if (result.model !== undefined)
        applyAttributes(
          span,
          modelResultAttributes(result.model, ctx.serializer, ctx.capture.recordOutputs),
        );
    },
    redact: (data, capture) =>
      capture.recordInputs
        ? data
        : {
            ...data,
            options: {
              ...data.options,
              messages: undefined,
              instructions: undefined,
              tools: undefined,
            },
          },
  },
  tool: {
    parents: ["step", "tool"],
    prepare({ options }, ctx) {
      const name = `execute_tool ${options.name}`;
      const delegates = options.kind === "subagent-call" || options.kind === "remote-agent-call";
      return {
        name,
        kind: options.kind === "remote-agent-call" ? "CLIENT" : "INTERNAL",
        attributes: {
          ...ctx.attributes,
          ...frameworkAttributes(ctx.identity.framework),
          ...attemptAttrs(ctx),
          ...namingAttributes(name, "execute_tool"),
          "gen_ai.agent.name": delegates ? options.name : ctx.identity.agentName,
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.call.id": options.callId,
          "gen_ai.tool.name": options.name,
          "gen_ai.tool.type": "function",
          "agent.action.kind": options.kind,
          "agent.action.name": options.kind === undefined ? undefined : options.name,
          "agent.invocation.role": delegates ? "caller" : undefined,
          "gen_ai.tool.call.arguments": ctx.capture.recordInputs
            ? ctx.serializer.json(options.arguments)
            : undefined,
        },
      };
    },
    complete(span, _data, result, ctx) {
      if (result.outcome !== undefined)
        applyAttributes(span, { "agent.action.outcome": result.outcome });
      if (ctx.capture.recordOutputs)
        applyAttributes(span, { "gen_ai.tool.call.result": ctx.serializer.json(result.output) });
    },
    redact: (data, capture) =>
      capture.recordInputs ? data : { ...data, options: { ...data.options, arguments: undefined } },
  },
  approval: {
    parents: ["tool", "activation"],
    prepare({ options }, ctx) {
      return {
        name: "agent.approval",
        attributes: {
          ...ctx.attributes,
          ...frameworkAttributes(ctx.identity.framework),
          ...(options.callId === undefined
            ? { "agent.turn.id": ctx.attempt.turnId }
            : attemptAttrs(ctx)),
          ...namingAttributes("agent.approval", "workflow"),
          ...agentAttributes(ctx.identity),
          "gen_ai.operation.name": "workflow",
          "gen_ai.tool.call.id": options.callId,
          "agent.action.name": options.toolName,
          "agent.approval.kind": options.kind ?? "tool-approval",
          "agent.connection.name": options.connectionName,
          "agent.approval.request_id": options.requestId,
          "agent.approval.request": ctx.capture.recordInputs
            ? ctx.serializer.json(options.request)
            : undefined,
        },
      };
    },
    complete(span, _data, result, ctx) {
      if (ctx.capture.recordOutputs)
        applyAttributes(span, {
          "agent.approval.response": ctx.serializer.json(result.response),
        });
    },
    redact: (data, capture) =>
      capture.recordInputs ? data : { ...data, options: { ...data.options, request: undefined } },
  },
  decision: {
    parents: ["activation", "step", "tool"],
    prepare({ options }, ctx) {
      const inRun = ctx.identity.runId !== "";
      const name = `decision ${options.modelId}`;
      return {
        name,
        kind: "CLIENT",
        attributes: {
          ...(inRun ? ctx.attributes : undefined),
          ...namingAttributes(name, "decision"),
          "agent.turn.id": inRun ? ctx.identity.turnId || undefined : undefined,
          "agent.decision.purpose": options.purpose,
          "gen_ai.agent.name": ctx.identity.agentName,
          "gen_ai.operation.name": "decision",
          "gen_ai.provider.name": options.provider,
          "gen_ai.request.model": options.modelId,
        },
      };
    },
    complete(span, _data, result, ctx) {
      if (ctx.capture.recordOutputs && Array.isArray(result.output) && result.output.length > 0)
        applyAttributes(span, { "gen_ai.decision.results": ctx.serializer.json(result.output) });
    },
  },
  memory: {
    parents: ["activation", "step", "tool"],
    prepare({ options }, ctx) {
      return {
        name: options.operation,
        kind: "CLIENT",
        attributes: {
          ...ctx.attributes,
          ...namingAttributes(options.operation),
          "gen_ai.operation.name": options.operation,
          "gen_ai.memory.store.id": options.storeId,
          "agent.memory.phase": options.phase,
          "agent.memory.slot": options.slot,
          "agent.turn.id": ctx.identity.turnId,
        },
      };
    },
    complete(span, _data, result, ctx) {
      if (result.recordCount !== undefined)
        applyAttributes(span, { "gen_ai.memory.record.count": result.recordCount });
      if (ctx.capture.recordInputs)
        applyAttributes(span, { "gen_ai.memory.records": ctx.serializer.json(result.records) });
    },
  },
};

const kind = <K extends ScopeData["type"]>(data: Extract<ScopeData, { type: K }>): Kind<K> =>
  kinds[data.type] as Kind<K>;

export const parentKinds = (data: ScopeData): readonly ScopeData["type"][] => kind(data).parents;

export function prepareScope(
  record: Omit<ScopeRecord, "reference">,
  serializer: ContentSerializer,
): PreparedSpan {
  const ctx: KindContext = {
    identity: record.identity,
    attributes: identityAttributes(record.identity),
    attempt: {
      turnId: record.identity.turnId,
      index: record.attempt?.index ?? 0,
      attempt: record.attempt?.attempt ?? 0,
    },
    capture: record.capture,
    serializer,
  };
  return {
    type: record.data.type,
    operationId: record.key,
    kind: "INTERNAL",
    ...kind(record.data).prepare(record.data, ctx),
    parent: record.parent,
    root: record.data.type === "activation" && record.parent === undefined,
    startTimeMs: record.startTimeMs,
    links: record.links,
  };
}

export function completeScope(
  span: TraceOperation,
  data: ScopeData,
  result: ScopeTerminal,
  capture: CaptureDecision,
  startTimeMs: number,
  serializer: ContentSerializer,
): void {
  const outcome = result.outcome ?? (result.failed ? "failed" : "completed");
  if (
    (data.type === "activation" || data.type === "approval") &&
    (result.outcomeUnknown !== true || result.failed === true)
  )
    applyAttributes(span, {
      [data.type === "activation" ? "agent.turn.outcome" : "agent.approval.outcome"]: outcome,
    });
  if (result.usage !== undefined)
    applyAttributes(
      span,
      usageAttributes(
        result.usage,
        data.type === "activation" || data.type === "model" || data.type === "decision",
      ),
    );
  kind(data).complete?.(span, data, result, { capture, startTimeMs, serializer, outcome });
  if (result.failed) span.fail(result.error, result.errorCode);
}

export function capturedScopeData(data: ScopeData, capture: CaptureDecision): ScopeData {
  if (!capture.emit) capture = { emit: false, recordInputs: false, recordOutputs: false };
  return kind(data).redact?.(data, capture) ?? data;
}

function modelResultAttributes(
  input: ModelResult,
  serializer: ContentSerializer,
  recordOutputs: boolean,
): Attributes {
  const attrs: Record<string, Attributes[string]> = {
    ...usageAttributes(input.usage, true),
    "gen_ai.response.id": input.responseId,
    "gen_ai.response.model": input.responseModelId,
    "gen_ai.response.finish_reasons": [input.finishReason],
  };
  if (!recordOutputs) return attrs;
  attrs["ai.response.finish_reason"] = input.finishReason;
  const { content } = input;
  if (content === undefined) return attrs;
  attrs["gen_ai.output.messages"] = serializer.outputMessages(content, input.finishReason);
  attrs["ai.response.reasoning"] = serializer.text(
    content
      .filter((p) => p.type === "reasoning")
      .map((p) => p.text)
      .filter((t) => t.trim().length > 0)
      .join("\n"),
  );
  attrs["ai.response.text"] = serializer.text(
    content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join(""),
  );
  const calls = content
    .filter((p) => p.type === "tool-call")
    .map(({ callId, input: i, toolName }) => ({ callId, input: i, toolName }));
  if (calls.length > 0) attrs["ai.response.tool_calls"] = serializer.json(calls);
  const results = content
    .filter((p) => p.type === "tool-result" || p.type === "tool-error")
    .map((p) =>
      p.type === "tool-result"
        ? { callId: p.callId, input: p.input, output: p.output, toolName: p.toolName }
        : {
            callId: p.callId,
            input: p.input,
            error: p.error instanceof Error ? p.error.message : p.error,
            toolName: p.toolName,
          },
    );
  if (results.length > 0) attrs["ai.response.tool_results"] = serializer.toolResults(results);
  return attrs;
}
