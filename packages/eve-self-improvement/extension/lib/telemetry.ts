import { otel } from "eve/instrumentation/otel";
export { toolFailure, type ToolFailureKind } from "./failure.js";
export { guardToolInput } from "./guard.js";
export { toolFailureCategory } from "./classify.js";

/** Exports OTel spans without recording model inputs or outputs; mount this policy in the host instrumentation. */
export const privateTelemetry = otel({
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
});
