import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
import { defineHarness } from "eve/experimental/harness";
import { defineDynamic, type DynamicModelContext } from "eve/models";
import { KEEP_GOING_CONTINUATION } from "./lib/keep-going";
import { recordAuditedModelCall } from "./lib/request-audit";

const DISABLED_AGENT_TOOL_REQUEST = "E2E_DISABLED_ROOT_AGENT_TOOL";
const CHILD_REQUEST = 'Call eve__reply exactly once with {"answer":"client-recursion-ok"}.';
const disabledAgentToolModel = mockModel({
  modelId: "disabled-root-agent-tool",
  respond: ({ tools }) => {
    if (tools.some((tool) => tool.name === "agent")) {
      throw new Error("The disabled built-in agent tool was exposed to the model.");
    }
    return "DISABLED-ROOT-AGENT-TOOL-HIDDEN";
  },
});
const childModel = mockModel({
  modelId: "recursive-client-result-child",
  respond: () => ({
    toolCalls: [{ name: "eve__reply", input: { answer: "client-recursion-ok" } }],
  }),
});

const config = e2eAgentConfig({
  mock: ({ lastUserMessage, messages, toolResults, userMessages }) => {
    if (lastUserMessage?.includes("Call hold_turn")) {
      return toolResults.some((entry) => entry.name === "hold_turn")
        ? "The review step finished."
        : { toolCalls: [{ name: "hold_turn", input: {} }] };
    }
    if (lastUserMessage === KEEP_GOING_CONTINUATION) {
      // History carries eve's note that no person sent the continuation.
      return messages.some((message) => message.text.includes("not by a person"))
        ? "KEEP-GOING-CONTINUATION-NOTED"
        : "The continuation arrived without eve's note.";
    }
    if (lastUserMessage?.includes("inspect_trace")) {
      const result = toolResults.find((entry) => entry.name === "inspect_trace");
      return result === undefined
        ? { toolCalls: [{ name: "inspect_trace", input: {} }] }
        : JSON.stringify(result.output);
    }
    if (lastUserMessage?.includes("favorite word") && lastUserMessage.includes("?")) {
      const remembered = userMessages
        .map((message) => /My favorite word is (\w+)/u.exec(message)?.[1])
        .find((word) => word !== undefined);
      return remembered ?? "No favorite word was provided.";
    }
    if (lastUserMessage?.startsWith("Call call_child ")) {
      const result = toolResults.find((entry) => entry.name === "call_child");
      return result === undefined
        ? { toolCalls: [{ name: "call_child", input: {} }] }
        : JSON.stringify(result.output);
    }
    if (lastUserMessage?.includes("read_audit_outbox")) {
      const result = toolResults.find((entry) => entry.name === "read_audit_outbox");
      return result === undefined
        ? { toolCalls: [{ name: "read_audit_outbox", input: {} }] }
        : JSON.stringify(result.output);
    }
    if (lastUserMessage === CHILD_REQUEST) {
      return {
        toolCalls: [{ name: "eve__reply", input: { answer: "client-recursion-ok" } }],
      };
    }
    return `Mock reply: ${lastUserMessage ?? ""}`;
  },
});
const { model, modelContextWindowTokens, ...agentConfig } = config;

function hasUserText(
  messages: Awaited<ReturnType<DynamicModelContext["messages"]>>,
  expected: string,
): boolean {
  return messages.some((message) => {
    if (message.role !== "user") return false;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return text === expected;
  });
}

const requestAuditHarness = defineHarness({
  call: async (ctx, below) => {
    recordAuditedModelCall(ctx.sessionId, ctx.step, ctx.purpose, ctx.request.messages);
    return await below();
  },
});

export default defineAgent({
  ...agentConfig,
  // This child exercises traced HTTP cleanup; schema-following has separate model evals.
  model: defineDynamic(async (ctx) => {
    const messages = await ctx.messages();
    if (hasUserText(messages, DISABLED_AGENT_TOOL_REQUEST)) {
      return { model: disabledAgentToolModel, modelContextWindowTokens: 1_000_000 };
    }
    if (hasUserText(messages, CHILD_REQUEST)) {
      return { model: childModel, modelContextWindowTokens: 1_000_000 };
    }
    return { model, modelContextWindowTokens };
  }),
  experimental: {
    ...config.experimental,
    harness: requestAuditHarness,
  },
  reasoning: "high",
});
