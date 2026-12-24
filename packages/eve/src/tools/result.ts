import type { CallObservation } from "#protocol/session-projection/observations.js";
import type { McpClientConnectionDefinition } from "#definitions/authoring/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#definitions/authoring/connections/openapi.js";
import { matchDefinitionSource } from "#internal/authored-definition/source-identity.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { WorkflowToolDefinition } from "#tools/workflow-definition.js";

/**
 * Narrowed tool result returned by {@link toolResultFrom} when the
 * settled call matches an authored {@link ToolDefinition}.
 *
 * `TOutput` is inferred from the tool definition's `execute` return type.
 */
export interface MatchedToolResult<TOutput> {
  readonly callId: string;
  readonly output: TOutput;
  readonly toolName: string;
}

/**
 * Narrowed tool result returned by {@link toolResultFrom} when the
 * settled call matches an MCP or OpenAPI connection.
 *
 * `output` stays `unknown` because connection tool schemas are remote.
 * `connectionToolName` is the unqualified connection tool name (e.g.
 * `"list_issues"`) while `toolName` is the full qualified name
 * (e.g. `"linear__list_issues"`).
 */
export interface MatchedConnectionResult {
  readonly callId: string;
  readonly connectionToolName: string;
  readonly output: unknown;
  readonly toolName: string;
}

type ConnectionDefinition = McpClientConnectionDefinition | OpenAPIConnectionDefinition;

/** A call observation, such as `call(ctx.view, event.data.callId)`. Missing calls match nothing. */
export type ToolResultSource =
  | Pick<CallObservation, "callId" | "kind" | "name" | "state" | "output">
  | undefined;

/**
 * Overloaded signature for {@link toolResultFrom}.
 */
export interface ToolResultFromFn {
  <TInput, TOutput>(
    result: ToolResultSource,
    tool: ToolDefinition<TInput, TOutput>,
  ): MatchedToolResult<TOutput> | undefined;

  <TInput, TOutput>(
    result: ToolResultSource,
    tool: WorkflowToolDefinition<TInput, TOutput>,
  ): MatchedToolResult<TOutput> | undefined;

  (result: ToolResultSource, connection: ConnectionDefinition): MatchedConnectionResult | undefined;
}

/**
 * Narrows a completed call observation to a typed tool or connection result by
 * matching against an authored definition object.
 *
 * Pass a `ToolDefinition` to get a typed `output`; pass an MCP or OpenAPI
 * connection definition to match any tool from that connection (`output`
 * stays `unknown`).
 *
 * Returns `undefined` when the call doesn't match, isn't a tool's, or
 * didn't complete.
 *
 * ```ts
 * "call.settled"(event, ctx) {
 *   const match = toolResultFrom(call(ctx.view, event.data.callId), weather);
 * }
 * ```
 */
export const toolResultFrom: ToolResultFromFn = toolResultFromImpl;

function completedToolCall(
  source: ToolResultSource,
): { readonly callId: string; readonly output: unknown; readonly toolName: string } | undefined {
  if (source?.kind !== "tool" || source.state !== "completed") return undefined;
  return { callId: source.callId, output: source.output, toolName: source.name };
}

function toolResultFromImpl<TInput, TOutput>(
  result: ToolResultSource,
  tool: ToolDefinition<TInput, TOutput>,
): MatchedToolResult<TOutput> | undefined;
function toolResultFromImpl<TInput, TOutput>(
  result: ToolResultSource,
  tool: WorkflowToolDefinition<TInput, TOutput>,
): MatchedToolResult<TOutput> | undefined;
function toolResultFromImpl(
  result: ToolResultSource,
  connection: ConnectionDefinition,
): MatchedConnectionResult | undefined;
function toolResultFromImpl(
  source: ToolResultSource,
  definition:
    | ToolDefinition<unknown, unknown>
    | WorkflowToolDefinition<unknown, unknown>
    | ConnectionDefinition,
): MatchedToolResult<unknown> | MatchedConnectionResult | undefined {
  const result = completedToolCall(source);
  if (result === undefined) return undefined;

  const match = matchDefinitionSource(definition, result.toolName);
  if (match === undefined) return undefined;

  if (match.kind === "tool") {
    return {
      callId: result.callId,
      output: result.output,
      toolName: result.toolName,
    };
  }
  return {
    callId: result.callId,
    connectionToolName: match.connectionToolName,
    output: result.output,
    toolName: result.toolName,
  };
}
