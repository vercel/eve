import { OTLPHttpJsonTraceExporter } from "@vercel/otel";
import { otelIntegration, type SpanProcessor } from "eve/instrumentation/otel";

/**
 * Shared instrumentation for e2e fixtures that export traces to Datadog.
 * Environments without `DD_API_KEY` keep telemetry enabled but do not
 * register an exporter.
 */
const datadogApiKey = process.env.DD_API_KEY?.trim();

export const inlineBenchmarkProcessor: SpanProcessor = {
  onStart() {},
  onEnd(value) {
    if (process.env.EVE_INLINE_BENCHMARK !== "1") return;
    const span = value as {
      name: string;
      attributes: Readonly<Record<string, unknown>>;
      spanContext(): { traceId: string; spanId: string };
    };
    const attributes = span.attributes;
    const outcome = attributes["workflow.inline.outcome"];
    if (typeof outcome !== "string" && span.name !== "workflow.inline.consume") return;
    const reference = span.spanContext();
    console.log(
      `EVE_INLINE_BENCHMARK=${JSON.stringify({
        operation: span.name === "workflow.inline.consume" ? "consume" : "send",
        traceId: reference.traceId,
        spanId: reference.spanId,
        runId: attributes["workflow.run.id"],
        requestId: attributes["vercel.request_id"] ?? attributes["faas.execution"],
        outcome,
        skipReason: attributes["workflow.inline.skip_reason"],
        notHeldReason: attributes["workflow.inline.not_held_reason"],
        firstStepMs: attributes["workflow.inline.time_to_first_step_ms"],
        flag: process.env.WORKFLOW_INLINE_DELIVERY,
        deploymentId: process.env.VERCEL_DEPLOYMENT_ID,
        region: process.env.VERCEL_REGION,
      })}`,
    );
  },
  async forceFlush() {},
  async shutdown() {},
};

export default otelIntegration({
  spanProcessors: process.env.EVE_INLINE_BENCHMARK === "1" ? [inlineBenchmarkProcessor] : [],
  ...(datadogApiKey
    ? {
        traceExporter: new OTLPHttpJsonTraceExporter({
          url: "https://vercel.integrations.otlp.datadoghq.com/v1/traces",
          headers: { "DD-API-KEY": datadogApiKey },
        }),
      }
    : {}),
  runtimeContext: () => ({
    "vercel.env": process.env.VERCEL_ENV ?? "",
  }),
});
