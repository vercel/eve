import { loadSkills } from "@eve-e2e/config/mock-script";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

const GIZMO_INSTRUCTIONS_TOKEN = "gizmo-instructions-ok-7K2M";
const JAVASCRIPT_INSTRUCTIONS_TOKEN = "javascript-instructions-ok-9P4R";
const LAYOUT_TOOL = "gizmo__gizmo_layout";
const PROBE_DIRECTIVE = "AUTHORED-BUNDLING-PROBE";
const PROBE_TOOL = "bundle_probe";
const SKILL_LOAD_DIRECTIVE = "SKILL-LOAD";

export function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";

  if (message.includes(PROBE_DIRECTIVE)) {
    const result = [...request.toolResults].reverse().find((entry) => entry.name === PROBE_TOOL);
    if (result === undefined) return { toolCalls: [{ name: PROBE_TOOL }] };
    return `${PROBE_DIRECTIVE}-COMPLETE`;
  }

  if (message.startsWith(SKILL_LOAD_DIRECTIVE)) {
    return loadSkills(request, message.slice(SKILL_LOAD_DIRECTIVE.length).trim().split(/\s+/u));
  }

  if (message.includes("Report both extension instruction tokens")) {
    const instructions = request.messages
      .filter((entry) => entry.role === "system")
      .map((entry) => entry.text)
      .join("\n");
    return [GIZMO_INSTRUCTIONS_TOKEN, JAVASCRIPT_INSTRUCTIONS_TOKEN]
      .filter((token) => instructions.includes(token))
      .join(" ");
  }

  if (message.includes("Call toolkit__toolkit_lookup")) {
    const calls = [
      "toolkit__toolkit_lookup",
      "toolkit-alt__toolkit_lookup",
      "toolkit__toolkit_budget",
      "toolkit__toolkit_budget",
      "toolkit-alt__toolkit_budget",
    ];
    const completed = request.toolResults;
    const next = calls.find((name, index) => {
      if (name.endsWith("_budget")) {
        const previousBudgetCalls = calls.slice(0, index).filter((call) => call === name).length;
        const completedBudgetCalls = completed.filter((entry) => entry.name === name).length;
        return completedBudgetCalls <= previousBudgetCalls;
      }
      return !completed.some((entry) => entry.name === name);
    });
    return next === undefined
      ? "Both mounts kept their own configuration and budget."
      : {
          toolCalls: [
            {
              input: next.endsWith("_lookup")
                ? { account: next.startsWith("toolkit-alt") ? "secondary" : "primary" }
                : {},
              name: next,
            },
          ],
        };
  }

  if (message.includes("Bump the toolkit budget twice")) {
    const toolkitCount = request.toolResults.filter(
      (entry) => entry.name === "toolkit__toolkit_budget",
    ).length;
    const gizmoCount = request.toolResults.filter(
      (entry) => entry.name === "gizmo__gizmo_budget",
    ).length;
    if (toolkitCount < 2) return { toolCalls: [{ input: {}, name: "toolkit__toolkit_budget" }] };
    if (gizmoCount < 1) return { toolCalls: [{ input: {}, name: "gizmo__gizmo_budget" }] };
    return "Extension budgets stayed isolated.";
  }

  if (message.includes("GADGET-OVERRIDE-PING")) {
    const steps: ReadonlyArray<{ readonly input: Record<string, unknown>; readonly name: string }> =
      [
        { input: { message: "eve" }, name: "gadget__gadget_echo" },
        { input: {}, name: "toolkit__toolkit_ping" },
        { input: {}, name: "local_ping" },
      ];
    const next = steps.find(
      (step) => !request.toolResults.some((entry) => entry.name === step.name),
    );
    return next === undefined
      ? "GADGET-OVERRIDE-PING-COMPLETE"
      : { toolCalls: [{ input: next.input, name: next.name }] };
  }

  if (message.includes(`Call \`${LAYOUT_TOOL}\``)) {
    const result = [...request.toolResults].reverse().find((entry) => entry.name === LAYOUT_TOOL);
    if (result === undefined) return { toolCalls: [{ name: LAYOUT_TOOL }] };
    return JSON.stringify(result.output);
  }

  return `Mock reply: ${message}`;
}
