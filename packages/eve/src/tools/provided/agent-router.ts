import { decideFor } from "#ai/decide.js";
import { renderTaskReceipt, TASK_TOOL_DESCRIPTION } from "#execution/tasks/render.js";
import {
  AGENT_ROUTER_INPUT_SCHEMA,
  AGENT_ROUTER_TOOL_DESCRIPTION,
  type AgentRouterInput,
} from "#execution/tools/agent-router.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { JsonValue } from "#shared/json.js";
import { programCallOutputSchema } from "#tools/framework/agent-contract.js";
import type { ToolDefinition } from "#tools/definition.js";
import { frameworkTool } from "./framework-tool.js";

export type { AgentRouterInput };

/**
 * The resumable tool {@link agentRouter} returns, which routes a task to the best available subagent.
 */
export type AgentRouterTool = ToolDefinition<AgentRouterInput, JsonValue>;

type AgentRouterState = {
  readonly name: string;
  readonly target: string;
};

async function chooseTarget(
  message: string,
  criteria: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const names = Object.keys(criteria);
  if (names.length === 0) {
    throw new Error("agentRouter requires at least one available agent with a description.");
  }
  if (names.length === 1) return names[0]!;
  const result = await decideFor("agent-routing", {
    signal,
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

/**
 * Defines a resumable tool that uses JEV to route a task across all available
 * agent targets. Each call runs as a task.
 */
export function agentRouter(): AgentRouterTool {
  return frameworkTool(
    defineResumableTool<AgentRouterInput, AgentRouterState, JsonValue>({
      availableInSubagents: false,
      builtinId: "eve:agent_router",
      description: `${AGENT_ROUTER_TOOL_DESCRIPTION} ${TASK_TOOL_DESCRIPTION}`,
      detaches: true,
      inputSchema: AGENT_ROUTER_INPUT_SCHEMA,
      onCancel: async (state, ctx) => {
        if (state?.name !== undefined && ctx.sessions !== undefined) {
          await ctx.sessions.cancel(state.name);
          await ctx.sessions.close(state.name);
        }
      },
      onSteer: "keep",
      resume: async (state, ev, ctx) => {
        const childEv = ev.kind === "child" ? ev.childEvents[0] : undefined;
        await ctx.sessions?.close(state.name);
        if (childEv === undefined || childEv.kind === "failed") {
          return {
            done: `Agent "${state.target}" failed to handle the task.`,
            isError: true,
          };
        }
        if (childEv.kind === "cancelled") {
          return {
            done: `Agent "${state.target}" was cancelled before completing.`,
            isError: true,
          };
        }
        return { done: childEv.output ?? null };
      },
      start: async (input, ctx) => {
        const toolName = ctx.toolName ?? "agent_router";
        const sessions = ctx.sessions;
        if (sessions === undefined) {
          throw new Error(`Tool "${toolName}" requires ctx.sessions.`);
        }
        const rawTargets = (await sessions.targets?.()) ?? {};
        const criteria = Object.fromEntries(
          Object.entries(rawTargets).flatMap(([name, metadata]) => {
            const description = metadata.description.trim();
            return description.length === 0 ? [] : [[name, description]];
          }),
        );
        const target = await chooseTarget(input.message, criteria, ctx.signal);
        const name = ctx.callId;
        const outputSchema = programCallOutputSchema(ctx.programCall, input);
        await sessions.open(name, {
          agent: target,
          onSettle: "deliver",
          ...(outputSchema !== undefined && { outputSchema }),
          relayApprovals: "human",
          toolName,
        });
        await sessions.send(name, input.message);
        if (ctx.programCall === true) {
          return { state: { name, target }, wait: { child: [name] } };
        }
        return {
          detach: {
            receipt: renderTaskReceipt({
              id: name,
              resumable: false,
              tool: toolName,
            }),
            state: { name, target },
            taskId: name,
            taskKind: "agent",
            wait: { child: [name] },
          },
        };
      },
    }),
  );
}
