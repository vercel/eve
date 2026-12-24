import { stopLateAgentSessionStep } from "#hosts/workflow/agent-sessions/steps.js";
import { recordRemoteChildBinding } from "#hosts/workflow/runtime/child-binding.js";
import {
  applyRunMessagesOn,
  type ApplyRunMessagesInput,
  type ApplyRunMessagesResult,
  type RunMessageChildren,
} from "#hosts/workflow/tools/apply-run-messages.js";

const WORKFLOW_CHILDREN: RunMessageChildren = {
  recordRemoteBinding: recordRemoteChildBinding,
  stopLate: stopLateAgentSessionStep,
};

export async function applyRunMessagesStep(
  input: ApplyRunMessagesInput,
): Promise<ApplyRunMessagesResult> {
  "use step";
  return await applyRunMessagesOn(WORKFLOW_CHILDREN)(input);
}
