import type { ProgramAgentCallInput } from "#execution/code-mode/agent-call-reference.js";
import type { JsonValue } from "#shared/json.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";

export type { ProgramAgentCallInput };

export async function callProgramAgent(
  input: ProgramAgentCallInput,
  ctx: WorkflowToolContext,
  name: string = ctx.toolName,
): Promise<JsonValue> {
  const { message, model, outputSchema, reasoning, target } = input;
  const options =
    model === undefined && reasoning === undefined
      ? undefined
      : {
          ...(model !== undefined && { model }),
          ...(reasoning !== undefined && { reasoning }),
        };
  const agent = ctx.agent(target, options);
  const response = await agent.send<JsonValue>(message, { outputSchema, signal: ctx.abortSignal });
  const result = await response.result();
  ctx.abortSignal.throwIfAborted();
  if (result.status === "failed") {
    throw new Error(`Agent "${name}" failed to handle the message: ${result.error.message}`);
  }
  if (result.status === "cancelled") {
    throw new Error(`Agent "${name}" was cancelled before completing.`);
  }
  return outputSchema !== undefined ? (result.data ?? null) : (result.reply ?? null);
}
