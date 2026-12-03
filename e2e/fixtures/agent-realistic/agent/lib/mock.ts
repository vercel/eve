import { CALL_TOOL, SEARCH_TOOL, SKILL_TOOL } from "@eve-e2e/config/catalog-tools";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

import {
  MODEL_DELAY,
  TICKETS_CONNECTION,
  approvalReply,
  compactionReply,
  delegationReply,
  discoveryReply,
  dynamicAndSkillsReply,
  sandboxReply,
  supportReply,
  workflowToolReply,
} from "./fixture";

const SUPPORT = /SUPPORT (\S+)/u;
const DELEGATE = /DELEGATE (\S+)/u;
const SANDBOX = /SANDBOX (\S+)/u;
const DYNAMIC = /DYNAMIC (\S+)/u;
const DISCOVER = /DISCOVER (\S+)/u;
const WORKFLOW = /WORKFLOW (\S+)/u;
const REFUND = /REFUND (\S+)/u;
const COMPACT = /COMPACT (\S+)/u;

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

/** How many tool-result steps have completed in the current turn. */
function toolStepsInTurn(request: MockModelRequest): number {
  return currentTurn(request).filter((message) => message.role === "tool").length;
}

/** Whether this step comes after a tool result in the current turn. */
function afterTools(request: MockModelRequest): boolean {
  return toolStepsInTurn(request) > 0;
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
  // Compaction summarization runs without tools and expects a plain text summary.
  if (request.tools.length === 0) {
    return {
      delay: MODEL_DELAY.replyStep,
      text: "Summary: earlier support account checks and notes were completed.",
    };
  }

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

  const dynamicAccount = DYNAMIC.exec(message)?.[1];
  if (dynamicAccount !== undefined) {
    if (afterTools(request))
      return { delay: MODEL_DELAY.replyStep, text: dynamicAndSkillsReply(dynamicAccount) };
    return {
      delay: MODEL_DELAY.toolStep,
      text: "Checking entitlements and loading the triage and tenant playbooks.",
      toolCalls: [
        { input: { accountId: dynamicAccount }, name: "dynamic_entitlements" },
        { input: { name: "triage" }, name: SKILL_TOOL },
        { input: { name: "tenant-playbook" }, name: SKILL_TOOL },
      ],
    };
  }

  const discoverInvoice = DISCOVER.exec(message)?.[1];
  if (discoverInvoice !== undefined) {
    const steps = toolStepsInTurn(request);
    if (steps === 0) {
      return {
        delay: MODEL_DELAY.toolStep,
        toolCalls: [{ input: { query: "invoice" }, name: SEARCH_TOOL }],
      };
    }
    if (steps === 1) {
      return {
        delay: MODEL_DELAY.toolStep,
        toolCalls: [
          {
            input: { input: { invoiceId: discoverInvoice }, name: "lookup_invoice" },
            name: CALL_TOOL,
          },
        ],
      };
    }
    return { delay: MODEL_DELAY.replyStep, text: discoveryReply(discoverInvoice) };
  }

  const workflowAccount = WORKFLOW.exec(message)?.[1];
  if (workflowAccount !== undefined) {
    if (afterTools(request))
      return { delay: MODEL_DELAY.replyStep, text: workflowToolReply(workflowAccount) };
    return {
      delay: MODEL_DELAY.toolStep,
      toolCalls: [
        {
          input: { accountId: workflowAccount, ticketId: `T-${workflowAccount}` },
          name: "escalate_ticket",
        },
      ],
    };
  }

  const refundInvoice = REFUND.exec(message)?.[1];
  if (refundInvoice !== undefined) {
    if (afterTools(request))
      return { delay: MODEL_DELAY.replyStep, text: approvalReply(refundInvoice) };
    return {
      delay: MODEL_DELAY.toolStep,
      toolCalls: [{ input: { amountUsd: 50, invoiceId: refundInvoice }, name: "issue_refund" }],
    };
  }

  const compactAccount = COMPACT.exec(message)?.[1];
  if (compactAccount !== undefined) {
    if (afterTools(request))
      return { delay: MODEL_DELAY.replyStep, text: compactionReply(compactAccount) };
    return {
      delay: MODEL_DELAY.toolStep,
      toolCalls: [{ input: { accountId: compactAccount }, name: "lookup_account" }],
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
