import type { MockModelRequest, MockModelResponse } from "eve/evals";

const HANDOFF = /^HANDOFF-(TOOL|WORKFLOW|DELEGATED) (\S+)/u;
const SUBSCRIPTION = /^(SUBSCRIBE|STOP) (\S+)/u;
const ROLLOUT_BRIEF = /ROLLOUT_BRIEF:([A-Za-z0-9_-]+)/u;

/**
 * `HANDOFF-TOOL <ref>` and `HANDOFF-WORKFLOW <ref>` call the matching hand-off tool, then reply
 * with its result. `HANDOFF-DELEGATED <ref>` asks the root copy to call `hand_off`, then replies
 * with the copy's result. `SUBSCRIBE <project>` subscribes to the project's `build.failed` events
 * with `eve__subscribe`, and `STOP <id>` stops a subscription with `eve__subscription_stop`; each
 * replies with `SUBSCRIPTION-RESULT` and the tool's output. `ROLLOUT_BRIEF:<key>` starts a gated
 * `prepare_brief` background task, optionally requests `approve_rollout`, waits for the task, and
 * summarizes the completed rollout checklist. Anything else echoes, recalls the latest reply for a
 * code word, or lists the tool results in the prompt when asked for them.
 */
export function respond(request: MockModelRequest): MockModelResponse | string {
  const rolloutBrief = request.userMessages
    .map((message) => ROLLOUT_BRIEF.exec(message))
    .find((match) => match !== null);
  if (rolloutBrief != null) return respondToRolloutBrief(request, rolloutBrief[1]!);
  const handOff = [...request.userMessages]
    .reverse()
    .map((message) => HANDOFF.exec(message.replace(/^[\s\S]*Caller message:\s*/u, "")))
    .find((match) => match !== null);
  if (handOff != null) return respondToHandOff(request, handOff[1]!, handOff[2]!);
  const { lastUserMessage, messages, toolResults } = request;
  const subscription = SUBSCRIPTION.exec(
    lastUserMessage?.replace(/^[\s\S]*Caller message:\s*/u, "") ?? "",
  );
  if (subscription !== null)
    return respondToSubscription(request, subscription[1]!, subscription[2]!);
  if (lastUserMessage?.includes("tool results")) {
    const results = toolResults.map(({ isError, name, output }) => ({ isError, name, output }));
    return `Mock reply: ${JSON.stringify(results)}`;
  }
  if (lastUserMessage?.includes("attached files")) {
    const attached = messages
      .filter((message) => message.role === "user")
      .map((message) => message.text)
      .filter((text) => text.includes("Attached file "));
    return `Mock reply: ${JSON.stringify(attached)}`;
  }
  return lastUserMessage?.includes("code word")
    ? `Mock reply: ${[...messages].reverse().find((message) => message.role === "assistant")?.text ?? ""}`
    : `Mock reply: ${lastUserMessage ?? ""}`;
}

function respondToHandOff(
  request: MockModelRequest,
  mode: string,
  sessionRef: string,
): MockModelResponse | string {
  if (mode === "DELEGATED") {
    // The root copy answers in a <task_result> once eve__task_wait returns.
    const taskResult = request.messages.find(
      (message) => message.role === "user" && message.text.startsWith("<task_result"),
    );
    if (taskResult !== undefined) return `HANDOFF-RESULT ${taskResult.text}`;
    if (request.toolResults.some((entry) => entry.name === "agent")) {
      return { toolCalls: [{ name: "eve__task_wait", input: {} }] };
    }
    return {
      toolCalls: [{ name: "agent", input: { message: `HANDOFF-TOOL ${sessionRef}` } }],
    };
  }
  const tool = mode === "TOOL" ? "hand_off" : "hand_off_workflow";
  const result = request.toolResults.find((entry) => entry.name === tool);
  if (result === undefined) return { toolCalls: [{ name: tool, input: { sessionRef } }] };
  return `HANDOFF-RESULT ${JSON.stringify(result.output ?? null)}`;
}

function respondToSubscription(
  request: MockModelRequest,
  mode: string,
  value: string,
): MockModelResponse | string {
  const tool = mode === "SUBSCRIBE" ? "eve__subscribe" : "eve__subscription_stop";
  const result = request.toolResults.find((entry) => entry.name === tool);
  if (result !== undefined)
    return `SUBSCRIPTION-RESULT ${JSON.stringify({ error: result.isError, output: result.output })}`;
  const input =
    mode === "SUBSCRIBE"
      ? { source: "events", event: "build.failed", input: { project: value }, ttlMs: 600_000 }
      : { id: value };
  return { toolCalls: [{ name: tool, input }] };
}

function respondToRolloutBrief(
  request: MockModelRequest,
  gateKey: string,
): MockModelResponse | string {
  const hasBriefStarted = request.toolResults.some((entry) => entry.name === "prepare_brief");
  if (!hasBriefStarted) {
    return {
      toolCalls: [
        {
          input: { gateKey, secretNotes: "SECRET_BRIEF_INPUT_ALPHA" },
          name: "prepare_brief",
        },
      ],
    };
  }

  const allUserText = request.userMessages.join("\n");
  const needsApproval =
    allUserText.includes("request rollout approval for eu-west") &&
    !request.toolResults.some((entry) => entry.name === "approve_rollout");
  if (needsApproval) {
    return {
      toolCalls: [
        {
          input: { region: "eu-west", secretReleaseKey: "SECRET_DEPLOY_KEY_BETA" },
          name: "approve_rollout",
        },
      ],
    };
  }

  const SETTLED_BRIEF_RESULT =
    /<task_result\s+id="[^"]*"\s+tool="prepare_brief"\s+status="(?:completed|failed)">/u;
  const hasTaskResult =
    request.messages.some(
      (message) => message.role === "user" && SETTLED_BRIEF_RESULT.test(message.text),
    ) ||
    request.toolResults.some(
      (entry) =>
        entry.name === "eve__task_wait" &&
        typeof entry.output === "string" &&
        SETTLED_BRIEF_RESULT.test(entry.output),
    );
  if (!hasTaskResult) {
    return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
  }

  const parts = ["Rollout checklist completed"];
  if (allUserText.includes("eu-west")) parts.push("for eu-west");
  if (allUserText.includes("EU status link")) parts.push("with the EU status link");
  return `${parts.join(" ")}.`;
}
