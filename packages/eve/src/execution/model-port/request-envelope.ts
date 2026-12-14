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
  let toolsBytes = 2;
  let toolsMedia = 0;
  let count = 0;
  for (const [name, tool] of Object.entries(input.tools)) {
    const schema = typeof tool.inputSchema === "function" ? tool.inputSchema() : tool.inputSchema;
    const inputSchema =
      schema === undefined
        ? undefined
        : "jsonSchema" in schema
          ? await schema.jsonSchema
          : serializeInputSchema(schema as ToolSchemaSource);
    const id = tool.type === "provider" ? tool.id : undefined;
    const args = tool.type === "provider" ? tool.args : undefined;
    const key = inputSchema !== null && typeof inputSchema === "object" ? inputSchema : undefined;
    const hit = key && toolCache.get(key);
    let m: Measurement;
    if (hit && hit[0] === name && hit[1] === tool.description && hit[2] === id && hit[3] === args) {
      m = hit[4];
    } else {
      m = measureValueTokens({ args, description: tool.description, id, inputSchema, name });
      if (key) toolCache.set(key, [name, tool.description, id, args, m]);
    }
    toolsBytes += m.bytes || 4;
    toolsMedia += m.mediaTokens;
    count += 1;
  }
  if (count > 1) toolsBytes += count - 1;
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
      Math.ceil(messagesM.densityTokens) +
      toolsMedia -
      (Math.ceil(historyM.bytes / 4) + historyM.mediaTokens + Math.ceil(historyM.densityTokens)),
  );
}
