import { inlineBenchmarkProcessor } from "@eve-e2e/config/instrumentation";
import { otelIntegration } from "eve/instrumentation/otel";
import { traceAuditProcessor } from "../lib/trace-audit";

export default otelIntegration({
  spanProcessors: [
    traceAuditProcessor,
    ...(process.env.EVE_INLINE_BENCHMARK === "1" ? [inlineBenchmarkProcessor] : []),
  ],
});
