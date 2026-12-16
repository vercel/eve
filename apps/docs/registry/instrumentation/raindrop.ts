import { defineRaindropInstrumentation } from "@raindrop-ai/eve";
import { otelIntegration } from "eve/instrumentation/otel";

export default defineRaindropInstrumentation({
  otelIntegration,
  writeKey: process.env.RAINDROP_WRITE_KEY,
});
