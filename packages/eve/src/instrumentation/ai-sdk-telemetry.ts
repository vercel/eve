import { OpenTelemetry } from "#compiled/@ai-sdk/otel/index.js";
import { registerTelemetry } from "ai";
import {
  getRegisteredTelemetryIntegrations,
  registerEveOtelIntegration,
  telemetryWithoutErrorContent,
} from "#instrumentation/ai-sdk-telemetry-registry.js";

export { getRegisteredTelemetryIntegrations, telemetryWithoutErrorContent };

export function ensureOtelIntegration(): void {
  registerEveOtelIntegration(() => new OpenTelemetry({ runtimeContext: true }), registerTelemetry);
}
