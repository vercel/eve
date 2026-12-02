import { CALL_TOOL } from "@eve-e2e/config/catalog-tools";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

import {
  MODEL_DELAY,
  TICKETS_CONNECTION,
  delegationReply,
  sandboxReply,
  supportReply,
} from "./fixture";

const SUPPORT = /SUPPORT (\S+)/u;
const DELEGATE = /DELEGATE (\S+)/u;
const SANDBOX = /SANDBOX (\S+)/u;

/** The current turn's messages: everything after its user message. */
function currentTurn(request: MockModelRequest): MockModelRequest["messages"] {
  let start = request.messages.length - 1;
  while (start >= 0) {
    const message = request.messages[start]!;
    if (message.role === "user" && message.text === request.lastUserMessage) break;
    start -= 1;
  }
  return request.messages.slice(start + 1);
}

/** Whether this step comes after a tool result in the current turn. */
function afterTools(request: MockModelRequest): boolean {
  return currentTurn(request).some((message) => message.role === "tool");
}

/** Whether the current turn has a task result from `tool` (the `[Tasks]` note eve adds). */
function hasTaskResult(request: MockModelRequest, tool: string): boolean {
  return currentTurn(request).some(
    (message) =>
      message.role === "user" &&
      message.text.includes(`tool="${tool}"`) &&
      message.text.includes("<task_result"),
  );
}

/**
 * The root agent's script. Each kind of turn is one step that plans tool calls (streamed with
 * provider-like timing), then a reply step.
 */
export function respondAsSupportAgent(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";

  const support = SUPPORT.exec(message)?.[1];
  if (support !== undefined) {
    if (afterTools(request)) return { delay: MODEL_DELAY.replyStep, text: supportReply(support) };
    return {
      delay: MODEL_DELAY.toolStep,
      text: "Checking the account, the docs, and the open ticket.",
      toolCalls: [
        { input: { accountId: support }, name: "lookup_account" },
        { input: { query: `${support} cannot invite teammates` }, name: "search_docs" },
        {
          input: { input: { accountId: support }, name: `${TICKETS_CONNECTION}__get_ticket` },
          name: CALL_TOOL,
        },
      ],
    };
  }

  const topic = DELEGATE.exec(message)?.[1];
  if (topic !== undefined) {
    if (hasTaskResult(request, "researcher"))
      return { delay: MODEL_DELAY.replyStep, text: delegationReply(topic) };
    if (afterTools(request)) return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    return {
      delay: MODEL_DELAY.toolStep,
      toolCalls: [{ input: { message: `Research ${topic} in the docs.` }, name: "researcher" }],
    };
  }

  const sandbox = SANDBOX.exec(message)?.[1];
  if (sandbox !== undefined) {
    if (afterTools(request)) return { delay: MODEL_DELAY.replyStep, text: sandboxReply(sandbox) };
    const path = `notes/${sandbox}.md`;
    return {
      delay: MODEL_DELAY.toolStep,
      toolCalls: [
        {
          input: { content: `# ${sandbox}\n\nticket: open\nplan: team\n`, filePath: path },
          name: "write_file",
        },
        { input: { command: `mkdir -p notes && grep -c ticket ${path} || true` }, name: "bash" },
      ],
    };
  }

  return `Mock reply: ${message}`;
}

/** The researcher subagent: one docs search, then its findings. */
export function respondAsResearcher(request: MockModelRequest): MockModelResponse {
  if (afterTools(request))
    return {
      delay: MODEL_DELAY.replyStep,
      text: "Findings: the docs cover it under Troubleshooting.",
    };
  return {
    delay: MODEL_DELAY.toolStep,
    toolCalls: [{ input: { query: request.lastUserMessage ?? "" }, name: "search_docs" }],
  };
}
