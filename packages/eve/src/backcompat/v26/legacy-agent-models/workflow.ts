import { sendToAgent, serveAgentLoop } from "#hosts/workflow/subagents/workflow.js";
import type { AgentModelsToolInput } from "#tools/framework/agent-contract.js";
import type { WorkflowServeContext, WorkflowServeReceive } from "#tools/workflow-definition.js";

export async function agentModelsServeWorkflow(
  receive: WorkflowServeReceive<AgentModelsToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<never> {
  "use workflow";

  const first = await receive();
  const initialModel = first.input.model;
  const initialReasoning = first.input.reasoning;
  const options =
    initialModel === undefined && initialReasoning === undefined
      ? undefined
      : {
          ...(initialModel !== undefined && { model: initialModel }),
          ...(initialReasoning !== undefined && { reasoning: initialReasoning }),
        };
  const agent = ctx.agent("agent", options);

  return await serveAgentLoop(first, receive, ctx, (call) => {
    if (call.input.model !== undefined && call.input.model !== initialModel) {
      throw new Error(
        "An agent task keeps the model it started with. This task has ended; start a new task to use another model.",
      );
    }
    if (call.input.reasoning !== undefined && call.input.reasoning !== initialReasoning) {
      throw new Error(
        "An agent task keeps the reasoning effort it started with. This task has ended; start a new task to use another reasoning effort.",
      );
    }
    return sendToAgent(agent, call);
  });
}
