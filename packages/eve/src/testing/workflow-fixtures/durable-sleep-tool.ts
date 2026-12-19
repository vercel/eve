import { z } from "#compiled/zod/index.js";
import { defineResumableTool, type ResumableToolSpec } from "#hosts/fenced/durable-tools.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";

export function createDurableSleepTool(): {
  readonly spec: ResumableToolSpec<{ readonly ms: number }, { readonly ms: number }, JsonValue>;
  readonly tool: ToolDefinition<{ readonly ms: number }, JsonValue>;
} {
  const spec: ResumableToolSpec<{ readonly ms: number }, { readonly ms: number }, JsonValue> = {
    resume: ({ ms }) => ({ done: { sleptMs: ms } }),
    start: ({ ms }, ctx) => ({ state: { ms }, wait: { wakeAt: ctx.now() + Math.max(0, ms) } }),
  };
  return {
    spec,
    tool: defineResumableTool({
      description: "Pause execution durably for the requested duration in milliseconds.",
      inputSchema: z.object({ ms: z.number().nonnegative() }),
      onSteer: "keep",
      ...spec,
    }),
  };
}
