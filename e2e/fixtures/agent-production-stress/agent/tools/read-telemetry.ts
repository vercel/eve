import { defineTool } from "eve/tools";
import { z } from "zod";

import { readProcessTelemetry, telemetryState } from "../lib/telemetry";

export default defineTool({
  description: "Reads durable per-step phase telemetry for the active stress session.",
  inputSchema: z.object({}),
  execute(_input, ctx) {
    const durable = telemetryState.get();
    const processTelemetry = readProcessTelemetry(ctx.session.id);
    return {
      observerCounts: processTelemetry.observerCounts,
      steps: durable.steps,
    };
  },
});
