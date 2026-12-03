import type { PortableStepOptions, PortableToolContext } from "#execution/portable-tools/types.js";
import type { ToolSchemaSource } from "#tools/schema.js";

const DURABLE_TOOL_BRAND = Symbol.for("eve.experimental.durable-tool");

export interface DurableToolContext {
  readonly signal?: AbortSignal;
  step<T>(name: string, fn: () => Promise<T> | T, options?: PortableStepOptions): Promise<T>;
  sleep(ms: number): Promise<void>;
  hook<T = unknown>(token: string): Promise<T>;
  ask<T = unknown>(question: unknown): Promise<T>;
  agent<T = unknown>(request: unknown): Promise<T>;
  continueAsNew(nextInput: unknown): Promise<never>;
}

export interface DurableToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly outputSchema?: ToolSchemaSource;
  readonly background?: boolean;
  execute(input: TInput, ctx: DurableToolContext): Promise<TOutput> | TOutput;
}

export interface DefinedDurableTool<
  TInput = unknown,
  TOutput = unknown,
> extends DurableToolDefinition<TInput, TOutput> {
  readonly [DURABLE_TOOL_BRAND]: true;
}

export function defineDurableTool<TInput = unknown, TOutput = unknown>(
  definition: DurableToolDefinition<TInput, TOutput>,
): DefinedDurableTool<TInput, TOutput> {
  return {
    ...definition,
    [DURABLE_TOOL_BRAND]: true,
  };
}

export function isDurableToolDefinition(value: unknown): value is DefinedDurableTool {
  return typeof value === "object" && value !== null && DURABLE_TOOL_BRAND in value;
}

export function asPortableToolHandler<TInput, TOutput>(
  tool: DurableToolDefinition<TInput, TOutput>,
): (input: TInput, ctx: PortableToolContext) => Promise<TOutput> {
  return async (input, ctx) => await tool.execute(input, ctx);
}
