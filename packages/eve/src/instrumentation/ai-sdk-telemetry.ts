import { OpenTelemetry } from "#compiled/@ai-sdk/otel/index.js";
import {
  aiSdkCapture,
  getRegisteredTelemetryIntegrations,
  registerEveOtelIntegration,
  telemetryWithoutErrorContent,
} from "#instrumentation/ai-sdk-telemetry-registry.js";

export { aiSdkCapture, getRegisteredTelemetryIntegrations, telemetryWithoutErrorContent };

export function ensureOtelIntegration(): void {
  registerEveOtelIntegration(() => new OpenTelemetry({ runtimeContext: true }));
}
