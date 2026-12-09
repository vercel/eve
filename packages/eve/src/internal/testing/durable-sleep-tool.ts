import { z } from "#compiled/zod/index.js";
import {
  defineBuiltinDurableTool,
  type BuiltinDurableBody,
} from "#execution/core-actors/durable-tools.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";

export function createDurableSleepTool(): {
  readonly body: BuiltinDurableBody<{ readonly ms: number }>;
  readonly tool: ToolDefinition<{ readonly ms: number }, JsonValue>;
} {
  const body: BuiltinDurableBody<{ readonly ms: number }> = async ({ ms }, ctx) => {
    await ctx.sleep(ms);
    return { sleptMs: ms };
  };
  return {
    body,
    tool: defineBuiltinDurableTool({
      description: "Pause execution durably for the requested duration in milliseconds.",
      inputSchema: z.object({ ms: z.number().nonnegative() }),
      run: body,
    }),
  };
}
