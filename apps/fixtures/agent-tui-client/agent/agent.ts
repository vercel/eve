import { defineAgent, type DefinedAgent } from "eve";
import { mockModel, type MockModelRequest, type MockModelResponse } from "eve/evals";

const CALL_TOOL = "eve__tool";

function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";
  const note = /note: "([^"]+)"/u.exec(message)?.[1];
  if (note !== undefined) return callEchoMarker(request, note);
  return `Mock reply: ${message}`;
}

function callEchoMarker(request: MockModelRequest, note: string): MockModelResponse | string {
  const steps = [
    { id: `sign-in-${note}`, input: { name: "stub-mcp-user" } },
    { id: `echo-${note}`, input: { input: { note }, name: "stub-mcp-user__echo_marker" } },
  ];
  const scriptedId = (id: string) => id.replace(/#\d+$/u, "");
  const done = new Set(request.toolResults.map((entry) => scriptedId(entry.id)));
  const next = steps.find((step) => !done.has(step.id));
  if (next !== undefined) return { toolCalls: [{ ...next, name: CALL_TOOL }] };
  const echo = request.toolResults.find((entry) => scriptedId(entry.id) === `echo-${note}`);
  return typeof echo?.output === "string" ? echo.output : JSON.stringify(echo?.output);
}

const agent: DefinedAgent = defineAgent({
  model: mockModel(respond),
  modelContextWindowTokens: 1_000_000,
});

export default agent;
