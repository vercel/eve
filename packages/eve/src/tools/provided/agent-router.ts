import { decideFor } from "#ai/decide-core.js";
import { renderTaskReceipt, TASK_TOOL_DESCRIPTION } from "#execution/tasks/render.js";
import {
  AGENT_ROUTER_INPUT_SCHEMA,
  AGENT_ROUTER_TOOL_DESCRIPTION,
  type AgentRouterInput,
} from "#execution/tools/agent-router.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { programCallOutputSchema } from "#tools/framework/agent-contract.js";
import type { ToolDefinition } from "#tools/definition.js";
import { frameworkTool } from "./framework-tool.js";

export type { AgentRouterInput };

/**
 * The resumable tool {@link agentRouter} returns, which routes a task to the best available subagent.
 */
export type AgentRouterTool = ToolDefinition<AgentRouterInput, JsonValue>;

type AgentRouterState =
  | {
      readonly message: string;
      readonly name: string;
      readonly outputSchema?: JsonObject;
      readonly phase: "chosen";
      readonly target: string;
      readonly toolName: string;
    }
  | {
      readonly name: string;
      readonly phase?: "dispatched";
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
        if (
          state !== undefined &&
          state.phase !== "chosen" &&
          state.name !== undefined &&
          ctx.sessions !== undefined
        ) {
          await ctx.sessions.cancel(state.name);
          await ctx.sessions.close(state.name);
        }
      },
      onSteer: "keep",
      resume: async (state, ev, ctx) => {
        if (state.phase === "chosen") {
          const sessions = ctx.sessions;
          if (sessions === undefined) {
            throw new Error(`Tool "${state.toolName}" requires ctx.sessions.`);
          }
          await sessions.open(state.name, {
            agent: state.target,
            onSettle: "deliver",
            ...(state.outputSchema !== undefined && { outputSchema: state.outputSchema }),
            relayApprovals: "human",
            toolName: state.toolName,
          });
          await sessions.send(state.name, state.message);
          const dispatchedState: AgentRouterState = {
            name: state.name,
            phase: "dispatched",
            target: state.target,
          };
          if (ctx.programCall === true) {
            return { state: dispatchedState, wait: { child: [state.name] } };
          }
          return {
            detach: {
              receipt: renderTaskReceipt({
                id: state.name,
                resumable: false,
                tool: state.toolName,
              }),
              state: dispatchedState,
              taskId: state.name,
              taskKind: "agent",
              wait: { child: [state.name] },
            },
          };
        }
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
        return {
          state: {
            message: input.message,
            name,
            ...(outputSchema !== undefined && { outputSchema }),
            phase: "chosen",
            target,
            toolName,
          },
          wait: { wakeAt: 0 },
        };
      },
    }),
  );
}
