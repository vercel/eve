import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent, type DefinedAgent } from "eve";
import { mockModel, type MockModelRequest, type MockModelResponse } from "eve/evals";

import { ANSWER, EDIT_NOTE } from "./lib/replies";

const agent: DefinedAgent = defineAgent({
  // Harness config wires the workflow world; the model is always this
  // fixture's scripted mock.
  ...e2eAgentConfig(),
  model: mockModel(respond),
});

export default agent;

function respond(request: MockModelRequest): MockModelResponse | string {
  if (request.toolResults.some((result) => result.name === "check_thread")) {
    const sawEdit = request.messages.some((message) => message.text.includes("slack_message_edit"));
    return sawEdit ? `${ANSWER} ${EDIT_NOTE}` : ANSWER;
  }
  if (request.userMessages.some((message) => message.includes("approval per query"))) {
    return { toolCalls: [{ name: "check_thread" }] };
  }
  return "ok";
}
