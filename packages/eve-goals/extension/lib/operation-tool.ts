import { defineTool } from "eve/tools";
import { resolveGoalsHost } from "./default-host.ts";
import { GOAL_TOOL_OPERATIONS } from "./goal-operation-schemas.ts";
import type { GoalOperationId } from "./host.ts";
import { goalFailure } from "./input-error.ts";

export function goalOperationTool(id: GoalOperationId) {
  const { description, input } = GOAL_TOOL_OPERATIONS[id];
  return defineTool({
    description,
    inputSchema: input,
    async execute(value, ctx) {
      try {
        return { ok: true as const, ...(await resolveGoalsHost().runOperation(id, value, ctx)) };
      } catch (error) {
        return goalFailure(error);
      }
    },
  });
}
