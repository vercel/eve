import { OTLPHttpProtoTraceExporter } from "@vercel/otel";
import { otelIntegration } from "eve/instrumentation/otel";

const endpoint = (process.env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com").replace(
  /\/+$/u,
  "",
);

const headers: Record<string, string> = {
  "x-api-key": process.env.LANGSMITH_API_KEY!,
};
if (process.env.LANGSMITH_PROJECT) {
  headers["Langsmith-Project"] = process.env.LANGSMITH_PROJECT;
}

export default otelIntegration({
  exportPolicy: {
    span: () => ({ redact: true, inputs: true, outputs: true }),
  },
  traceExporter: new OTLPHttpProtoTraceExporter({
    url: `${endpoint}/otel/v1/traces`,
    headers,
  }),
});
