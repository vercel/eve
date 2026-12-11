import type { JsonValue } from "#shared/json.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";

import { callProgramAgent, type ProgramAgentCallInput } from "#execution/code-mode/agent-call.js";

export async function programAgentCallWorkflow(
  input: ProgramAgentCallInput,
  ctx: WorkflowToolContext,
): Promise<JsonValue> {
  "use workflow";

  return await callProgramAgent(input, ctx);
}
