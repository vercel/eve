import { decideFor } from "#ai/decide.js";
import type { JsonValue } from "#shared/json.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";
import type { AgentRouterInput } from "#execution/tools/agent-router.js";

export async function runAgentRouterTask(
  input: AgentRouterInput,
  ctx: WorkflowToolContext,
): Promise<JsonValue> {
  "use workflow";

  const target = await chooseTarget(input.message, descriptions(ctx), ctx.abortSignal);
  const response = await ctx.agent(target).send(input.message, { signal: ctx.abortSignal });
  const { reply, status } = await response.result();
  if (status === "failed") {
    throw new Error(`Agent "${target}" failed to handle the task.`);
  }
  if (status === "cancelled") {
    throw new Error(`Agent "${target}" was cancelled before completing.`);
  }
  return reply ?? null;
}

async function chooseTarget(
  message: string,
  criteria: Record<string, string>,
  abortSignal: AbortSignal,
): Promise<string> {
  "use step";

  const names = Object.keys(criteria);
  if (names.length === 0) {
    throw new Error("agentRouter requires at least one available agent with a description.");
  }
  if (names.length === 1) return names[0]!;

  const result = await decideFor("agent-routing", {
    signal: abortSignal,
    state: { message },
    questions: {
      route: {
        type: "choice",
        instructions: "Which subagent should handle this task?",
        criteria,
      },
    },
  });
  return result.answers.route.choice;
}

function descriptions(ctx: WorkflowToolContext): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ctx.agents).flatMap(([name, metadata]) => {
      const description = metadata.description.trim();
      return description.length === 0 ? [] : [[name, description]];
    }),
  );
}
