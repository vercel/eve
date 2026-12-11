import type { ModelMessage, ToolSet } from "ai";

import { serializeInputSchema, type ToolSchemaSource } from "#tools/schema.js";
import { measureValueTokens } from "#execution/model-port/token-estimate.js";

type Measurement = ReturnType<typeof measureValueTokens>;
const toolCache = new WeakMap<object, readonly [string, unknown, unknown, unknown, Measurement]>();

export async function estimateRequestEnvelope(input: {
  readonly history: readonly ModelMessage[];
  readonly instructions: unknown;
  readonly messages: readonly ModelMessage[];
  readonly tools: ToolSet;
}): Promise<number> {
  const entries = Object.entries(input.tools);
  let toolsBytes = 2 + Math.max(0, entries.length - 1);
  let toolsMedia = 0;
  for (const [name, tool] of entries) {
    const schema = typeof tool.inputSchema === "function" ? tool.inputSchema() : tool.inputSchema;
    const inputSchema =
      schema === undefined
        ? undefined
        : "jsonSchema" in schema
          ? await schema.jsonSchema
          : serializeInputSchema(schema as ToolSchemaSource);
    const isProvider = tool.type === "provider";
    const id = isProvider ? tool.id : undefined;
    const args = isProvider ? tool.args : undefined;
    const key = inputSchema && typeof inputSchema === "object" ? inputSchema : undefined;
    const hit = key && toolCache.get(key);
    const m =
      hit && hit[0] === name && hit[1] === tool.description && hit[2] === id && hit[3] === args
        ? hit[4]
        : measureValueTokens({ args, description: tool.description, id, inputSchema, name });
    if (key && m !== hit?.[4]) toolCache.set(key, [name, tool.description, id, args, m]);
    toolsBytes += m.bytes || 4;
    toolsMedia += m.mediaTokens;
  }
  const messagesM = measureValueTokens(input.messages);
  const historyM =
    input.messages === input.history ||
    (input.messages.length === input.history.length &&
      input.messages.every((m, i) => m === input.history[i]))
      ? messagesM
      : measureValueTokens(input.history);
  const shellM = measureValueTokens({ instructions: input.instructions, messages: [], tools: [] });
  return Math.max(
    0,
    Math.ceil((shellM.bytes + messagesM.bytes + toolsBytes - 4) / 4) +
      shellM.mediaTokens +
      messagesM.mediaTokens +
      toolsMedia -
      (Math.ceil(historyM.bytes / 4) + historyM.mediaTokens),
  );
}
