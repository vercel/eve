import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const baseUrl = (process.env.LMNR_BASE_URL || "https://api.lmnr.ai").replace(/\/+$/u, "");

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: `${baseUrl}/v1/traces`,
    headers: {
      Authorization: `Bearer ${process.env.LMNR_PROJECT_API_KEY!}`,
    },
  }),
});
