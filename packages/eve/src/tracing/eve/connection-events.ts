import {
  ROOT_CONTEXT,
  context,
  trace,
  type Context,
  type SpanContext,
} from "#compiled/@opentelemetry/api/index.js";
import { otelTelemetry } from "#compiled/@vercel/agent-runs/index.js";
import {
  activeTraceOperation,
  truncateTelemetryText,
  withErrorContent,
} from "#compiled/@vercel/agent-runs/otel.js";
import { contextStorage, type AlsContext } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { sessionAgent } from "#definitions/agent.js";
import { getInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import { createLogger, logError } from "#internal/logging.js";
import { formatTraceparent } from "#protocol/traceparent.js";
import { resolveTracePolicy } from "#shared/trace-policy.js";
import { ContextAgentTraceStateStore } from "#tracing/eve/agent-trace-context-store.js";
import { markAgentTraceContext } from "#tracing/eve/agent-trace-context.js";
import { withChannelAudience } from "#tracing/eve/channel-audience-context.js";
import { eveOutputMapping } from "#tracing/eve/profile.js";

const log = createLogger("connection.events");
const SAFE_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "MCPClientError",
]);
const SAFE_ERROR_CODES = new Set([
  "invalid_delivery",
  "verification_unavailable",
  "configuration_error",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const SUBSCRIPTION_STATUSES = new Set([
  "pending",
  "active",
  "needs_auth",
  "stopped",
  "expired",
  "failed",
]);

export function connectionEventTraceContext(value: unknown): SpanContext | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { traceId, spanId, traceFlags } = value as Partial<SpanContext>;
  if (
    typeof traceId !== "string" ||
    typeof spanId !== "string" ||
    (traceFlags !== 0 && traceFlags !== 1)
  )
    return undefined;
  const ref = { traceId, spanId, traceFlags };
  return formatTraceparent(ref) === undefined ? undefined : ref;
}

export function connectionEventAttributes(input: {
  connectionName: string;
  sessionId?: string;
  subscriptionId?: string;
  deliveryId?: string;
  bindingId?: string;
}): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    "agent.connection.name": input.connectionName,
    "agent.run.id": input.sessionId,
    "connect.subscription.id": input.subscriptionId,
    "connect.delivery.id": input.deliveryId,
    "eve.connection.event.binding.id": input.bindingId,
  }))
    if (v !== undefined) attrs[k] = truncateTelemetryText(v, 256);
  return attrs;
}

export function connectionEventError(error: unknown): Error {
  const summary = new Error("Connection event operation failed");
  if (error instanceof Error && SAFE_ERROR_NAMES.has(error.name)) summary.name = error.name;
  if (typeof error !== "object" || error === null) return summary;
  const c = error as { code?: unknown; status?: unknown; statusCode?: unknown };
  const safeCode =
    typeof c.code === "number" && Number.isFinite(c.code)
      ? c.code
      : typeof c.code === "string" && SAFE_ERROR_CODES.has(c.code)
        ? c.code
        : undefined;
  if (safeCode !== undefined) Object.assign(summary, { code: safeCode });
  const status = c.statusCode ?? c.status;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599)
    Object.assign(summary, { statusCode: status });
  return summary;
}

type EventOperation =
  | "catalog"
  | "subscribe"
  | "get"
  | "unsubscribe"
  | "onEvent"
  | "onGap"
  | "onTerminated";

export async function withConnectionEventSpan<T>(
  input: {
    ctx: AlsContext;
    connectionName: string;
    operation: EventOperation;
    subscriptionId?: string;
    deliveryId?: string;
    bindingId?: string;
    requestTraceContext?: SpanContext;
  },
  execute: (reference?: SpanContext) => Promise<T>,
): Promise<T> {
  return contextStorage.run(input.ctx, async () => {
    const telemetry = otelTelemetry({
      tracerName: "eve.connection.events",
      mapping: eveOutputMapping(),
    });
    const attributes = connectionEventAttributes({
      ...input,
      sessionId: input.ctx.require(SessionIdKey),
    });
    const run = async (reference?: SpanContext) => {
      try {
        return await execute(reference);
      } catch (error) {
        logError(log, "connection event operation failed", connectionEventError(error), {
          ...attributes,
          operation: input.operation,
        });
        throw error;
      }
    };
    const host = sideSpanHost(input.ctx, connectionEventTraceContext(input.requestTraceContext));
    if (host === undefined) return telemetry.suppressed!(() => run());
    const name = `agent.connection.event.${input.operation}`;
    const span = telemetry.startSpan(
      {
        type: "step",
        operationId: name,
        name,
        kind: input.operation.startsWith("on") ? "CONSUMER" : "INTERNAL",
        attributes: { ...attributes, "operation.name": name, "resource.name": name },
      },
      { context: host },
    );
    try {
      const result = await telemetry.run(
        {
          type: "step",
          reference: span.reference,
          capture: { emit: true, recordInputs: false, recordOutputs: false },
        },
        () => run(connectionEventTraceContext(span.reference)),
        host,
      );
      if (
        (input.operation === "subscribe" ||
          input.operation === "get" ||
          input.operation === "unsubscribe") &&
        typeof result === "object" &&
        result !== null
      ) {
        const sub = result as { id?: unknown; status?: unknown };
        if (typeof sub.id === "string")
          span.setAttribute("connect.subscription.id", truncateTelemetryText(sub.id, 256));
        if (typeof sub.status === "string" && SUBSCRIPTION_STATUSES.has(sub.status))
          span.setAttribute("connect.subscription.status", sub.status);
      }
      span.setAttribute("eve.connection.event.outcome", "completed");
      span.setStatus("OK");
      return result;
    } catch (error) {
      span.setAttribute("eve.connection.event.outcome", "failed");
      span.fail(undefined, "connection_event_error");
      throw error;
    } finally {
      span.end();
      await getInstrumentationRuntime()!
        .forceFlush()
        .catch(() => log.warn("flushing connection event traces failed"));
    }
  });
}

export function sideSpanHost(
  ctx: AlsContext,
  requestTraceContext?: SpanContext,
): Context | undefined {
  const settings = getInstrumentationRuntime()?.otelSettings;
  if (settings === undefined) return undefined;
  const sessionId = ctx.require(SessionIdKey);
  const saved = new ContextAgentTraceStateStore().get("session", sessionId);
  const session = readInstrumentationSessionContext(ctx);
  const decision =
    session.traceSeed?.decision ??
    saved?.decision ??
    resolveTracePolicy(settings.tracePolicy, {
      ...session.conversation,
      agentName: sessionAgent(ctx).name ?? "eve",
    });
  const active = activeTraceOperation();
  const ref = requestTraceContext ?? active?.reference ?? saved?.context;
  if (
    decision.action === "drop" ||
    active?.capture.emit === false ||
    (session.traceSeed !== undefined && (session.traceSeed.traceFlags & 1) === 0) ||
    (saved !== undefined && (saved.context.traceFlags & 1) === 0) ||
    (ref !== undefined && (ref.traceFlags & 1) === 0)
  )
    return undefined;
  const parent =
    ref === undefined ? context.active() : trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(ref));
  return markAgentTraceContext(
    withErrorContent(withChannelAudience(parent, session.audience), false),
  );
}
