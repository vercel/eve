import type { ActiveOperation, CaptureDecision } from "./types.js";

const INPUT_ATTRS = new Set([
  "agent.channel.delivery.input",
  "agent.session.title",
  "agent.approval.request",
  "ai.documents",
  "ai.prompt",
  "ai.prompt.toolChoice",
  "ai.prompt.tools",
  "ai.value",
  "ai.values",
  "gen_ai.input.messages",
  "gen_ai.memory.records",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.definitions",
]);

const OUTPUT_ATTRS = new Set([
  "agent.approval.response",
  "ai.embedding",
  "ai.embeddings",
  "ai.ranking",
  "ai.response.files",
  "ai.response.object",
  "ai.response.reasoning",
  "ai.response.text",
  "ai.response.toolCalls",
  "ai.response.tool_calls",
  "ai.response.tool_results",
  "ai.toolCall.args",
  "ai.toolCall.result",
  "gen_ai.decision.results",
  "gen_ai.output.messages",
  "gen_ai.tool.call.result",
]);

const INPUT_POLICY = "agent.trace.content.input";
const OUTPUT_POLICY = "agent.trace.content.output";

/** What one destination is willing to receive. */
export interface ResolvedContentOptions {
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}

const isDeclined = (key: string, c: ResolvedContentOptions): boolean =>
  (!c.recordInputs && INPUT_ATTRS.has(key)) || (!c.recordOutputs && OUTPUT_ATTRS.has(key));

export function preservingCapturePolicy(
  attributes: Readonly<Record<string, unknown>>,
  original: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const kept = { ...attributes };
  if (INPUT_POLICY in original) kept[INPUT_POLICY] = original[INPUT_POLICY];
  if (OUTPUT_POLICY in original) kept[OUTPUT_POLICY] = original[OUTPUT_POLICY];
  return kept;
}

/**
 * The attributes with the declined content removed, or `undefined` when there
 * was none to remove.
 */
export function withoutDeclinedContent(
  attributes: Readonly<Record<string, unknown>>,
  content: ResolvedContentOptions,
): Record<string, unknown> | undefined {
  const keys = Object.keys(attributes);
  const narrows =
    (!content.recordInputs && attributes[INPUT_POLICY] === true) ||
    (!content.recordOutputs && attributes[OUTPUT_POLICY] === true);
  if (!narrows && !keys.some((key) => isDeclined(key, content))) return undefined;

  const kept: Record<string, unknown> = {};
  for (const key of keys) {
    if (isDeclined(key, content)) continue;
    const value = attributes[key];
    kept[key] =
      (key === INPUT_POLICY && value === true && !content.recordInputs) ||
      (key === OUTPUT_POLICY && value === true && !content.recordOutputs)
        ? false
        : value;
  }
  return kept;
}

export function intersectCapture(
  capture: CaptureDecision,
  ceiling?: CaptureDecision,
): CaptureDecision {
  const emit = capture.emit && (ceiling?.emit ?? true);
  return {
    emit,
    recordInputs: emit && capture.recordInputs && (ceiling?.recordInputs ?? true),
    recordOutputs: emit && capture.recordOutputs && (ceiling?.recordOutputs ?? true),
  };
}

export function activeOperation(
  operation: ActiveOperation,
  capture: CaptureDecision,
): ActiveOperation {
  const { mcp } = operation;
  return {
    type: operation.type,
    reference: operation.reference,
    capture,
    memory: operation.memory,
    mcp: mcp && {
      update: (input) => mcp.update(input),
      error: (error, type) =>
        mcp.error(
          capture.recordOutputs ? error : undefined,
          type ?? (error instanceof Error ? error.name : undefined),
        ),
      arguments: (value) => {
        if (capture.recordInputs) mcp.arguments(value);
      },
      result: (value) => {
        if (capture.recordOutputs) mcp.result(value);
      },
    },
  };
}
