import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
import {
  defineHarness,
  type EveModelMessage,
  type HarnessTurnCallContext,
} from "eve/experimental/harness";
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
    if (lastUserMessage?.includes("[repair:parallel-1]")) {
      return toolResults.length === 0
        ? { toolCalls: [{ id: "repair-call-a", name: "inspect_trace", input: {} }] }
        : "Parallel step one saved.";
    }
    if (lastUserMessage?.includes("[repair:parallel-2]")) {
      return toolResults.length < 2
        ? { toolCalls: [{ id: "repair-call-b", name: "inspect_trace", input: {} }] }
        : "Parallel seed ready.";
    }
    if (lastUserMessage?.includes("[repair:inline-1]")) {
      return "Inline step one saved.";
    }
    if (lastUserMessage?.includes("[repair:inline-2]")) {
      return "Inline seed ready.";
    }
    if (lastUserMessage?.includes("[repair:mismatch-1]")) {
      return "Mismatch step one saved.";
    }
    if (lastUserMessage?.includes("[repair:mismatch-2]")) {
      return toolResults.length === 0
        ? { toolCalls: [{ id: "repair-mismatch-a", name: "inspect_trace", input: {} }] }
        : "Mismatch seed ready.";
    }
    if (lastUserMessage?.includes("[repair:followup-")) {
      return JSON.stringify({
        roles: messages
          .filter((message) => message.role !== "system")
          .map((message) => message.role),
        toolResults: toolResults.map((entry) => ({
          id: entry.id,
          name: entry.name,
          output: entry.output,
          isError: entry.isError,
        })),
        userMessages,
      });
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

function messageText(message: EveModelMessage | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function maybeSeedToolHistoryRepair(ctx: HarnessTurnCallContext): void {
  const reqMessages = ctx.request.messages;
  const lastUser = [...reqMessages].reverse().find((message) => message.role === "user");
  const lastUserText = messageText(lastUser);

  if (lastUserText.includes("[repair:parallel-2]") && reqMessages.length === 7) {
    ctx.rewriteHistory((messages) => {
      if (
        messages.length !== 7 ||
        messages[1]?.role !== "assistant" ||
        messages[2]?.role !== "tool" ||
        messages[5]?.role !== "assistant" ||
        messages[6]?.role !== "tool"
      ) {
        return messages;
      }
      return messages.map((message, index): EveModelMessage => {
        if (index === 1 && message.role === "assistant") {
          return {
            ...message,
            content: [
              { type: "tool-call", callId: "repair-call-a", toolName: "inspect_trace", input: {} },
              { type: "tool-call", callId: "repair-call-b", toolName: "inspect_trace", input: {} },
            ],
          };
        }
        if (index === 2 && message.role === "tool") {
          return {
            ...message,
            content: [
              {
                type: "tool-result",
                callId: "repair-call-a",
                toolName: "inspect_trace",
                output: { marker: "PARALLEL_OUTPUT_A" },
                outputKind: "json",
              },
            ],
          };
        }
        if (index === 5 && message.role === "assistant") {
          return { ...message, content: "Intervening acknowledgement." };
        }
        if (index === 6 && message.role === "tool") {
          return {
            ...message,
            content: [
              {
                type: "tool-result",
                callId: "repair-call-b",
                toolName: "inspect_trace",
                output: { marker: "PARALLEL_OUTPUT_B" },
                outputKind: "json",
              },
            ],
          };
        }
        return message;
      });
    });
    return;
  }

  if (lastUserText.includes("[repair:inline-2]") && reqMessages.length === 3) {
    ctx.rewriteHistory((messages) => {
      if (messages.length !== 3 || messages[1]?.role !== "assistant") return messages;
      return messages.map((message, index): EveModelMessage => {
        if (index === 1 && message.role === "assistant") {
          return {
            ...message,
            content: [
              {
                type: "tool-call",
                callId: "repair-inline-a",
                toolName: "inspect_trace",
                input: {},
              },
              {
                type: "tool-result",
                callId: "repair-inline-a",
                toolName: "inspect_trace",
                output: { marker: "INLINE_OUTPUT_A" },
                outputKind: "json",
              },
            ],
          };
        }
        return message;
      });
    });
    return;
  }

  if (lastUserText.includes("[repair:mismatch-2]") && reqMessages.length === 5) {
    ctx.rewriteHistory((messages) => {
      if (
        messages.length !== 5 ||
        messages[1]?.role !== "assistant" ||
        messages[3]?.role !== "assistant" ||
        messages[4]?.role !== "tool"
      ) {
        return messages;
      }
      return messages.map((message, index): EveModelMessage => {
        if (index === 1 && message.role === "assistant") {
          return {
            ...message,
            content: [
              {
                type: "tool-call",
                callId: "repair-mismatch-a",
                toolName: "inspect_trace",
                input: {},
              },
            ],
          };
        }
        if (index === 3 && message.role === "assistant") {
          return { ...message, content: "Intervening acknowledgement." };
        }
        if (index === 4 && message.role === "tool") {
          return {
            ...message,
            content: [
              {
                type: "tool-result",
                callId: "repair-mismatch-a",
                toolName: "other_tool",
                output: { marker: "MISMATCH_WRONG_TOOL" },
                outputKind: "json",
              },
            ],
          };
        }
        return message;
      });
    });
  }
}

const requestAuditHarness = defineHarness({
  call: async (ctx, below) => {
    recordAuditedModelCall(ctx.sessionId, ctx.step, ctx.purpose, ctx.request.messages);
    const result = await below();
    if (ctx.purpose === "turn") {
      maybeSeedToolHistoryRepair(ctx);
    }
    return result;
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
