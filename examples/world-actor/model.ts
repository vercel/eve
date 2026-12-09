import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";

type Role = "assistant" | "researcher";
type Reply =
  | { readonly text: string }
  | { readonly tool: string; readonly input: Record<string, unknown> };

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function lastUserText(prompt: LanguageModelV3Prompt): string {
  for (const message of [...prompt].reverse()) {
    if (message.role !== "user") continue;
    return message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join(" ")
      .trim();
  }
  return "";
}

function trailingToolResult(prompt: LanguageModelV3Prompt) {
  const last = prompt.at(-1);
  if (last?.role !== "tool") return undefined;
  for (const part of last.content) {
    if (part.type !== "tool-result") continue;
    const output = part.output as { readonly type: string; readonly value?: unknown };
    return { toolName: part.toolName, value: output.value };
  }
  return undefined;
}

// A deterministic stand-in for a real model, so the example runs with no API key.
// It reads the conversation and picks the tool a real model would call.
function decide(role: Role, prompt: LanguageModelV3Prompt): Reply {
  if (role === "researcher") {
    return { text: "eve runs durable sessions natively on Workflow Worlds." };
  }
  const result = trailingToolResult(prompt);
  if (result !== undefined) {
    const value = result.value as Record<string, unknown> | string | undefined;
    switch (result.toolName) {
      case "remember": {
        const notes = (value as { notes?: string[] }).notes ?? [];
        return { text: `Saved. I now hold ${notes.length} note(s): ${notes.join("; ")}.` };
      }
      case "ship":
        return { text: `Shipped ${(value as { shipped?: string }).shipped}.` };
      case "nap":
        return { text: `Back after a durable ${(value as { sleptMs?: number }).sleptMs} ms nap.` };
      case "agent":
        return {
          text: `The researcher says: ${typeof value === "string" ? value : JSON.stringify(value)}`,
        };
      default:
        return { text: `Done: ${JSON.stringify(value)}` };
    }
  }
  const text = lastUserText(prompt);
  const remember = /^remember (.+)$/i.exec(text);
  if (remember) return { input: { note: remember[1] }, tool: "remember" };
  const ship = /^ship (\w+)/i.exec(text);
  if (ship) return { input: { target: ship[1] }, tool: "ship" };
  if (/\b(nap|sleep|wait)\b/i.test(text)) return { input: { ms: 1_500 }, tool: "nap" };
  if (/\bresearcher\b/i.test(text)) {
    return { input: { prompt: text, target: "researcher" }, tool: "agent" };
  }
  return { text: `You said: ${text}` };
}

export function mockModel(role: Role) {
  let calls = 0;
  return new MockLanguageModelV3({
    doStream: async (options: LanguageModelV3CallOptions) => {
      calls += 1;
      const reply = decide(role, options.prompt);
      const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }];
      if ("text" in reply) {
        const id = `t-${calls}`;
        parts.push({ id, type: "text-start" });
        for (const word of reply.text.split(/(?<= )/))
          parts.push({ delta: word, id, type: "text-delta" });
        parts.push({ id, type: "text-end" });
        parts.push({ finishReason: { raw: "stop", unified: "stop" }, type: "finish", usage });
      } else {
        parts.push({
          input: JSON.stringify(reply.input),
          toolCallId: `${role}-call-${calls}`,
          toolName: reply.tool,
          type: "tool-call",
        });
        parts.push({
          finishReason: { raw: "tool_calls", unified: "tool-calls" },
          type: "finish",
          usage,
        });
      }
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  });
}

// Set EVE_EXAMPLE_MODEL (for example "anthropic/claude-sonnet-4.5") and AI_GATEWAY_API_KEY
// to use a real model through the AI Gateway instead.
export const exampleModel = (role: Role) => process.env.EVE_EXAMPLE_MODEL ?? mockModel(role);
