import { activeAlsContext } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { instrumentationScope } from "#instrumentation/scope.js";
import { context as otelContext, type Context } from "@opentelemetry/api";

import type { InvokeToolResult } from "#channel/invoke-tool.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { buildConversationContext } from "#channel/conversation-context.js";
import {
  toolCallIdempotencyKey,
  type InstrumentationScope,
  type InstrumentationHooks,
} from "#instrumentation/lifecycle.js";
import { getInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import {
  ContextAgentTraceStateStore,
  readSessionTraceDecision,
} from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { createLogger, formatError } from "#context/logging.js";
import {
  applyLiveDeliveryAudienceCeiling,
  DROP_INSTRUMENTATION,
  intersectInstrumentationDecisions,
  isSampledTrace,
  readInstrumentationDecision,
  resolveTracePolicy,
  resolveTracePolicyDecision,
  traceContentCeilingToDecision,
} from "#shared/trace-policy.js";
import {
  currentCapture,
  otelTelemetry,
  type Attributes,
  type SpanWriter,
} from "@vercel/agent-runs";
import { contentAttribute, mcpLifecycle, withErrorContent } from "@vercel/agent-runs/otel";
import {
  DIRECT_TOOL_CALL_ATTRIBUTE,
  DIRECT_TOOL_CALL_VALUE,
} from "#instrumentation/tracing/local/inspection.js";
import { markAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import {
  operationConversationId,
  withOperationTraceContext,
} from "#instrumentation/tracing/eve/conversation-context.js";
import { MCP_SERIALIZER } from "#instrumentation/tracing/eve/mcp.js";
import { eveOutputMapping } from "#instrumentation/tracing/eve/profile.js";

const log = createLogger("invoke-tool");
const DIRECT_TOOL_SCHEMA_VERSION = 4;
const agentTelemetry = otelTelemetry({ tracerName: "eve.agent", mapping: eveOutputMapping() });

export interface InvokeToolTraceOrigin {
  readonly adapter: ChannelAdapter<any>;
  readonly agentName: string;
  readonly channelName: string;
}

export async function withInvokeToolSpan(
  input: {
    readonly agentName: string;
    readonly auth: SessionAuthContext;
    readonly input: unknown;
    readonly callId: string;
    readonly origin: InvokeToolTraceOrigin | undefined;
    readonly sessionId: string;
    readonly toolName: string;
  },
  run: (observer: InvokeToolObserver) => Promise<InvokeToolResult>,
): Promise<InvokeToolResult> {
  const inherited = currentCapture();
  const base = withErrorContent(otelContext.active(), false);
  const runtime = getInstrumentationRuntime();
  try {
    return await otelContext.with(base, () => traced(input, base, inherited, run));
  } finally {
    await runtime?.forceFlush().catch((error: unknown) => {
      log.warn("flushing a tool call's trace failed", { error: formatError(error) });
    });
  }
}

export interface InvokeToolObserver {
  executing(input: unknown): Promise<void>;
  executed(
    outcome: (
      | { readonly type: "result"; readonly output: unknown }
      | { readonly type: "error"; readonly error: unknown }
    ) & { readonly durationMs: number },
  ): Promise<void>;
  failedWith(error: unknown): void;
}

async function traced(
  input: Parameters<typeof withInvokeToolSpan>[0],
  base: Context,
  inherited: ReturnType<typeof currentCapture>,
  run: (observer: InvokeToolObserver) => Promise<InvokeToolResult>,
): Promise<InvokeToolResult> {
  const runtime = getInstrumentationRuntime();
  if (runtime === undefined) return await run(silentObserver);
  const telemetry = agentTelemetry;

  const conversation = buildConversationContext(
    {
      adapter: input.origin?.adapter ?? { kind: "channel" },
      auth: input.auth,
      channelName: input.origin?.channelName,
    },
    resolveInstrumentationEnvironment(),
  );
  const activeCtx = activeAlsContext();
  const savedSession =
    activeCtx === undefined
      ? undefined
      : new ContextAgentTraceStateStore(activeCtx).get("session", input.sessionId);
  const session =
    activeCtx === undefined ? undefined : readInstrumentationSessionContext(activeCtx);
  const hooks =
    runtime.hooks.forTrace?.(
      { agentName: input.agentName, ...conversation },
      {
        ceiling: session?.forwardedTracePolicy?.ceiling,
        ...(activeCtx !== undefined && { ctx: activeCtx }),
      },
    ) ?? runtime.hooks;
  const scope: InstrumentationScope = instrumentationScope(
    {
      runId: input.callId,
      attempt: 0,
      channelAudience: conversation.audience,
      functionId: input.agentName,
      rootSessionId: savedSession?.rootSessionId ?? input.sessionId,
      sessionId: input.sessionId,
      traceSessionId: savedSession?.traceSessionId ?? input.sessionId,
    },
    0,
  );
  const events = toolCallEvents(hooks, scope, input);

  const settings = runtime.otelSettings;
  if (settings === undefined) return await events.run(run, undefined);

  const activeSessionId = activeCtx?.get(SessionIdKey);
  const persisted =
    activeCtx === undefined
      ? undefined
      : (readSessionTraceDecision(activeCtx, input.sessionId) ??
        (activeSessionId !== undefined && activeSessionId !== input.sessionId
          ? readSessionTraceDecision(activeCtx, activeSessionId)
          : undefined));
  const forwardedTracePolicy = session?.forwardedTracePolicy;
  const ceilingDecision =
    forwardedTracePolicy === undefined
      ? undefined
      : traceContentCeilingToDecision(forwardedTracePolicy.ceiling);
  const baseDecision =
    session?.traceSeed?.decision !== undefined
      ? session.traceSeed.decision
      : persisted !== undefined
        ? readInstrumentationDecision(persisted)
        : session?.traceSeed !== undefined
          ? resolveTracePolicyDecision(isSampledTrace(session.traceSeed), conversation)
          : resolveTracePolicy(
              settings.tracePolicy,
              { agentName: input.agentName, ...conversation },
              (error) =>
                log.warn("tracePolicy threw; dropping the tool call's trace", {
                  error: formatError(error),
                }),
            );
  const decision =
    baseDecision === undefined
      ? DROP_INSTRUMENTATION
      : ceilingDecision === undefined
        ? baseDecision
        : intersectInstrumentationDecisions(baseDecision, ceilingDecision);
  if (decision.action === "drop" || inherited?.emit === false) {
    const suppressed = telemetry.suppressed;
    return await (suppressed !== undefined
      ? suppressed(() => events.run(run, undefined))
      : events.run(run, undefined));
  }
  const content = applyLiveDeliveryAudienceCeiling(
    decision,
    conversation.audience,
    forwardedTracePolicy,
    conversation.environment,
  );
  const recordInputs =
    content.action === "record" && content.recordInputs && inherited?.recordInputs !== false;
  const recordOutputs =
    content.action === "record" && content.recordOutputs && inherited?.recordOutputs !== false;

  const spanName = `execute_tool ${input.toolName}`;
  const parent = withOperationTraceContext(withChannelAudience(base, conversation.audience), scope);
  const attributes: Record<string, Attributes[string]> = {
    "agent.tool.is_framework": false,
    "gen_ai.agent.name": input.agentName,
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.call.id": input.callId,
    "gen_ai.tool.name": input.toolName,
    "gen_ai.tool.type": "function",
    [DIRECT_TOOL_CALL_ATTRIBUTE]: DIRECT_TOOL_CALL_VALUE,
    "operation.name": "execute_tool",
    "resource.name": spanName,
    "agent.run.id": input.sessionId,
    "agent.trace.schema.version": DIRECT_TOOL_SCHEMA_VERSION,
    "gen_ai.conversation.id": operationConversationId({ sessionId: input.sessionId }),
  };
  if (input.origin !== undefined) {
    attributes["eve.channel.kind"] = conversation.channel.kind;
    attributes["eve.channel.name"] = input.origin.channelName;
  }
  const span = otelContext.with(parent, () =>
    telemetry.startSpan(
      { type: "tool", operationId: input.callId, name: spanName, kind: "INTERNAL", attributes },
      { context: parent },
    ),
  );
  const capture = { emit: true, recordInputs, recordOutputs };
  const host = markAgentTraceContext(withErrorContent(parent, recordOutputs));
  const mcp = mcpLifecycle({
    serializer: MCP_SERIALIZER,
    ...capture,
    write: (attributes) => setDefined(span, attributes),
    error: (error, errorType) => span.fail(recordOutputs ? error : undefined, errorType),
  });

  let failure: { readonly error: unknown } | undefined;
  const spanState = {
    failedWith: (error: unknown) => {
      failure = { error };
    },
    recordInputs,
    span,
  };
  try {
    const result = await telemetry.run(
      { type: "tool", reference: span.reference, capture, mcp },
      () => events.run(run, spanState),
      host,
    );
    span.setAttribute("eve.tool.outcome", result.outcome);
    if (result.outcome === "completed" && recordOutputs) {
      const output = contentAttribute(result.output);
      if (output !== undefined) span.setAttribute("gen_ai.tool.call.result", output);
    }
    if (result.outcome === "failed" && result.error.code === "INVALID_INPUT") {
      span.fail(undefined, "invalid-input");
    } else if (result.outcome === "failed") {
      span.fail(
        recordOutputs ? failure?.error : undefined,
        failure === undefined ? result.outcome : undefined,
      );
    }
    return result;
  } catch (error) {
    span.fail(recordOutputs ? error : undefined);
    throw error;
  } finally {
    span.end();
  }
}

const silentObserver: InvokeToolObserver = {
  executed: async () => {},
  executing: async () => {},
  failedWith: () => {},
};

function toolCallEvents(
  hooks: InstrumentationHooks,
  scope: InstrumentationScope,
  input: { readonly callId: string; readonly toolName: string; readonly input: unknown },
) {
  const capturesInputs = hooks.capturesInputs ?? hooks.capturesContent;
  const capturesOutputs = hooks.capturesOutputs ?? hooks.capturesContent;
  const idempotencyKey = toolCallIdempotencyKey(scope, input.callId, 0);
  return {
    async run(
      run: (observer: InvokeToolObserver) => Promise<InvokeToolResult>,
      spanState:
        | {
            readonly failedWith: (error: unknown) => void;
            readonly recordInputs: boolean;
            readonly span: SpanWriter;
          }
        | undefined,
    ): Promise<InvokeToolResult> {
      let durationMs: number | undefined;
      let failure: unknown;
      const observer: InvokeToolObserver = {
        async executing(checked) {
          if (spanState?.recordInputs) {
            const args = contentAttribute(checked);
            if (args !== undefined) spanState.span.setAttribute("gen_ai.tool.call.arguments", args);
          }
        },
        async executed(outcome) {
          durationMs = outcome.durationMs;
          spanState?.span.setAttribute("gen_ai.execute_tool.duration", durationMs / 1000);
        },
        failedWith(error) {
          failure = error;
          spanState?.failedWith(error);
        },
      };
      await hooks.publish({
        capability: { kind: "tool", name: input.toolName },
        callId: input.callId,
        frameworkTool: false,
        idempotencyKey,
        input: capturesInputs ? input.input : undefined,
        scope,
        toolName: input.toolName,
        type: "call.requested",
      });
      let result: InvokeToolResult;
      try {
        result = await run(observer);
      } catch (error) {
        await hooks.publish({
          durationMs,
          error: capturesOutputs ? error : undefined,
          idempotencyKey,
          outcome: "failed",
          scope,
          type: "call.settled",
        });
        throw error;
      }
      await hooks.publish({
        durationMs,
        idempotencyKey,
        outcome: result.outcome,
        scope,
        type: "call.settled",
        reason: result.outcome === "rejected" ? result.reason : undefined,
        cause: result.outcome === "rejected" ? result.cause : undefined,
        error:
          capturesOutputs && result.outcome === "failed" ? (failure ?? result.error) : undefined,
        output: capturesOutputs && result.outcome === "completed" ? result.output : undefined,
      });
      return result;
    },
  };
}

function setDefined(span: SpanWriter, attributes: Attributes): void {
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) span.setAttribute(name, value);
  }
}
