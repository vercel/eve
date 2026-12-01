import type { Attributes, ContentSerializer } from "./types.js";

/** MCP request details to record on the active span, such as the connection, method, session, and response status. */
export interface McpUpdate {
  readonly connectionName?: string;
  readonly method?: string;
  readonly toolName?: string;
  readonly protocolVersion?: string;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly statusCode?: string | number;
}

/** Records an MCP request's metadata, arguments, result, and error on its span, honoring the capture decision. */
export interface McpLifecycle {
  update(input: McpUpdate): void;
  error(error?: unknown, type?: string): void;
  arguments(value: unknown): void;
  result(value: unknown): void;
}

/** Creates an {@link McpLifecycle} that writes MCP and GenAI attributes through `write`, recording arguments and results only when the capture allows inputs or outputs. */
export function mcpLifecycle(input: {
  readonly write: (attributes: Attributes) => void;
  readonly error: (error?: unknown, type?: string) => void;
  readonly serializer: ContentSerializer;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}): McpLifecycle {
  return {
    update(u) {
      if (u.connectionName !== undefined && u.method !== undefined) {
        const isTool = u.method === "tools/call";
        input.write({
          "agent.connection.name": u.connectionName,
          "mcp.method.name": u.method,
          "network.protocol.name": "http",
          "network.transport": "tcp",
          "mcp.protocol.version": u.protocolVersion,
          "jsonrpc.request.id": u.requestId,
          "gen_ai.operation.name": isTool ? "execute_tool" : undefined,
          "gen_ai.tool.name": isTool ? u.toolName : undefined,
        });
      }
      if (u.sessionId !== undefined) input.write({ "mcp.session.id": u.sessionId });
      if (u.statusCode !== undefined) input.write({ "rpc.response.status_code": u.statusCode });
    },
    error: (error, type) =>
      input.error(
        input.recordOutputs ? error : undefined,
        type ?? (error instanceof Error ? error.name : undefined),
      ),
    arguments: (value) => {
      if (input.recordInputs)
        input.write({ "gen_ai.tool.call.arguments": input.serializer.json(value) });
    },
    result: (value) => {
      if (input.recordOutputs)
        input.write({ "gen_ai.tool.call.result": input.serializer.json(value) });
    },
  };
}

export interface MemoryToolStore {
  readonly storeId: string;
  readonly slot: string;
}

/** Names the memory store a tool call reads or writes, matching the memory operation spans. */
export interface MemoryToolLifecycle {
  store(input: MemoryToolStore): void;
}

export const memoryToolLifecycle = (
  write: (attributes: Attributes) => void,
): MemoryToolLifecycle => ({
  store: ({ storeId, slot }) =>
    write({ "gen_ai.memory.store.id": storeId, "agent.memory.slot": slot }),
});
