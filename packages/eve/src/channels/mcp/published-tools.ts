import { fromJsonSchema, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

import type { AgentToolDescription } from "#channel/agent-description.js";
import type { InvokeToolFn, InvokeToolResult } from "#channel/invoke-tool.js";
import { createLogger, logError } from "#context/logging.js";
import type { McpToolsFilter } from "#channels/mcp/index.js";
import type { McpRequestPrincipals } from "#channel/mcp-forwarded-principal-header.js";
import {
  defineMcpTool,
  McpToolOperationError,
  type McpCallToolResult,
  type McpContent,
  type McpServerTool,
  type McpToolCallContext,
} from "#channels/mcp/streamable-http-server.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";
import { isObject } from "#shared/guards.js";

export const MCP_TOOL_SESSIONS_EXTENSION = "dev.eve/tool-sessions";
export const MCP_TOOL_SESSION_META_KEY = "dev.eve/tool-session";

const log = createLogger("mcp.tools");
const warnedReserved = new Set<string>();
const MCP_JSON_SCHEMA_VALIDATOR = new CfWorkerJsonSchemaValidator();

export function fromMcpJsonSchema(schema: Parameters<typeof fromJsonSchema>[0]) {
  return fromJsonSchema(schema, MCP_JSON_SCHEMA_VALIDATOR);
}

export async function createPublishedTools(input: {
  readonly filter?: McpToolsFilter;
  readonly include?: ReadonlySet<string>;
  readonly invokeTool: InvokeToolFn;
  readonly principals: McpRequestPrincipals;
  readonly reserved: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly toolMeta?: ReadonlyMap<string, JsonObject>;
  readonly tools: readonly AgentToolDescription[];
}): Promise<McpServerTool[]> {
  let tools = input.tools.filter((tool) => {
    if (input.include !== undefined && !input.include.has(tool.name)) return false;
    if (!input.reserved.has(tool.name)) return true;
    if (!warnedReserved.has(tool.name)) {
      warnedReserved.add(tool.name);
      log.warn(
        `mcpChannel does not publish the tool "${tool.name}": the channel serves that name.`,
      );
    }
    return false;
  });
  if (input.filter !== undefined) {
    try {
      const selected = await input.filter({
        principal: input.principals.current,
        signal: input.signal,
        tools: Object.freeze(
          tools.map((tool) =>
            Object.freeze({
              ...tool,
              ...(tool.annotations !== undefined && {
                annotations: Object.freeze({ ...tool.annotations }),
              }),
            }),
          ),
        ),
      });
      const names = readSelectedToolNames(selected);
      tools = tools.filter((tool) => names.has(tool.name));
    } catch (error) {
      const errorId = logError(log, "MCP tool filter failed", error);
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `The server could not select tools. (errorId: ${errorId})`,
      );
    }
  }
  return tools.map((tool) => {
    const meta = input.toolMeta?.get(tool.name);
    return defineMcpTool({
      definition: {
        ...(tool.annotations !== undefined && { annotations: tool.annotations }),
        description: tool.description,
        inputSchema: fromMcpJsonSchema(tool.inputSchema),
        meta,
        name: tool.name,
        outputSchema:
          tool.outputSchema === undefined ? undefined : fromMcpJsonSchema(tool.outputSchema),
        ...(tool.title !== undefined && { title: tool.title }),
      },
      async call(value, context) {
        const { current, forwarder, initiator } = input.principals;
        const key = toolSessionKey(context);
        const result = await input.invokeTool(tool.name, value, {
          auth: current,
          forwardedBy: forwarder,
          initiator,
          key,
          signal: context.signal,
        });
        return toCallToolResult(tool.name, result, tool.outputSchema !== undefined);
      },
    });
  });
}

function readSelectedToolNames(value: unknown): ReadonlySet<string> {
  const invalid = () =>
    new TypeError("mcpChannel tools.filter must return an array or Set of tool names.");
  if (!Array.isArray(value) && !(value instanceof Set)) throw invalid();
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name !== "string") throw invalid();
    names.add(name);
  }
  return names;
}

function toolSessionKey(context: McpToolCallContext): string | undefined {
  const declared = context.clientCapabilities;
  const extensions = isObject(declared) ? declared.extensions : undefined;
  if (!isObject(extensions) || !isObject(extensions[MCP_TOOL_SESSIONS_EXTENSION])) {
    return undefined;
  }
  const key = context.meta?.[MCP_TOOL_SESSION_META_KEY];
  if (key === undefined || typeof key === "string") return key;
  throw new McpToolOperationError(
    "invalid_input",
    `_meta["${MCP_TOOL_SESSION_META_KEY}"] must be a string.`,
  );
}

function modelOutputContent(modelOutput: ToolModelOutput): McpContent[] {
  switch (modelOutput.type) {
    case "text":
    case "error-text":
      return [{ text: modelOutput.value, type: "text" }];
    case "json":
      return [{ text: JSON.stringify(modelOutput.value ?? null), type: "text" }];
    case "content":
      return modelOutput.value.map((part, index): McpContent => {
        if (part.type === "text") return { text: part.text, type: "text" };
        if (part.data.type === "url") {
          return {
            mimeType: part.mediaType,
            name: part.filename ?? part.data.url,
            type: "resource_link",
            uri: part.data.url,
          };
        }
        if (part.mediaType.startsWith("image/")) {
          return { data: part.data.data, mimeType: part.mediaType, type: "image" };
        }
        return {
          resource: {
            blob: part.data.data,
            mimeType: part.mediaType,
            uri: `file:///${encodeURIComponent(part.filename ?? `result-${index}`)}`,
          },
          type: "resource",
        };
      });
  }
}

function toCallToolResult(
  name: string,
  result: InvokeToolResult,
  hasOutputSchema: boolean,
): McpCallToolResult<JsonValue> {
  switch (result.outcome) {
    case "completed": {
      const output = result.output as JsonValue;
      const { modelOutput } = result;
      const isError = modelOutput.type === "error-text";
      const content = modelOutputContent(modelOutput);
      const structured =
        hasOutputSchema || isJsonObjectValue(output)
          ? { content, structuredContent: output ?? null }
          : { content };
      return isError ? { ...structured, isError: true } : structured;
    }
    case "rejected":
      if (result.cause !== undefined) throw new McpToolOperationError("denied", result.reason);
      if (result.reason === "approval-required")
        throw new McpToolOperationError(
          "approval_required",
          `The tool "${name}" needs a person's approval, which this MCP channel cannot ask for. Call it from a conversation instead.`,
        );
      if (result.reason === "sign-in-required")
        throw new McpToolOperationError(
          "authorization_required",
          `The tool "${name}" needs a sign-in to ${result.connections?.join(", ") ?? "its connections"}, which this MCP channel cannot ask for. Sign in from a conversation, then call it again.`,
        );
      throw new McpToolOperationError("denied", result.reason);
    case "failed":
      throw new McpToolOperationError(
        result.error.code === "INVALID_INPUT" ? "invalid_input" : "internal",
        result.error.message,
      );
  }
}
