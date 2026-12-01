import { registerTelemetry, type Telemetry } from "ai";
import { OpenTelemetry } from "#compiled/@ai-sdk/otel/index.js";
import type { InstrumentationHooks } from "#instrumentation/lifecycle.js";
import { createLogger } from "#internal/logging.js";

const log = createLogger("harness.ai-sdk-telemetry");
let registered = false;
let eveOtelIntegration: Telemetry | undefined;
let errorSafeEveOtelIntegration: Telemetry | undefined;
let warnedMissing = false;

export const aiSdkCapture = (
  content: { readonly recordInputs: boolean; readonly recordOutputs: boolean },
  hooks: Pick<InstrumentationHooks, "authoredCapturesInputs" | "authoredCapturesOutputs">,
) => ({
  recordInputs: content.recordInputs || hooks.authoredCapturesInputs === true,
  recordOutputs: content.recordOutputs || hooks.authoredCapturesOutputs === true,
});

export function ensureOtelIntegration(): void {
  if (registered) return;
  registered = true;
  eveOtelIntegration = new OpenTelemetry({ runtimeContext: true });
  errorSafeEveOtelIntegration = telemetryWithoutErrorContent(eveOtelIntegration);
  registerTelemetry(eveOtelIntegration);
}

export function getRegisteredTelemetryIntegrations(options?: {
  readonly excludeEveOtelIntegration?: boolean;
  readonly sanitizeEveOtelErrors?: boolean;
}): readonly Telemetry[] {
  const list = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS ?? [];
  const integrations =
    options?.excludeEveOtelIntegration === true
      ? list.filter((i) => i !== eveOtelIntegration)
      : list;
  if (options?.sanitizeEveOtelErrors !== true) return integrations;
  let matched = false;
  const sanitized = integrations.map((i) => {
    if (i !== eveOtelIntegration || errorSafeEveOtelIntegration === undefined) return i;
    matched = true;
    return errorSafeEveOtelIntegration;
  });
  if (!matched && options.excludeEveOtelIntegration !== true && !warnedMissing) {
    warnedMissing = true;
    log.warn("could not sanitize eve's AI SDK OpenTelemetry integration", {
      reason:
        eveOtelIntegration === undefined
          ? "eve OpenTelemetry integration was not registered"
          : "registered integration identity did not match",
    });
  }
  return sanitized;
}

/** @internal */
export function telemetryWithoutErrorContent(integration: Telemetry): Telemetry {
  const genericError = () => new Error("AI SDK operation failed");
  return new Proxy(integration, {
    get(target, prop) {
      if (prop === "onError" && target.onError !== undefined)
        return (event: unknown) =>
          target.onError!(
            typeof event === "object" && event !== null
              ? { ...event, error: genericError() }
              : genericError(),
          );
      if (prop === "onToolExecutionEnd" && target.onToolExecutionEnd !== undefined)
        return (event: Parameters<NonNullable<Telemetry["onToolExecutionEnd"]>>[0]) =>
          target.onToolExecutionEnd!(
            event.toolOutput.type === "tool-error"
              ? { ...event, toolOutput: { ...event.toolOutput, error: genericError() } }
              : event,
          );
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
