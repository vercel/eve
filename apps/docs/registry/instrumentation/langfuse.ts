import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const baseUrl = (process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com").replace(
  /\/+$/u,
  "",
);

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: `${baseUrl}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Bearer ${process.env.LANGFUSE_SECRET_KEY!}`,
      "langfuse-project-id": process.env.LANGFUSE_PROJECT_ID!,
      "x-langfuse-ingestion-version": "4",
    },
  }),
});
