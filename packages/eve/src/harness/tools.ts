import { mintClearance, requireClearance, type Clearance } from "#harness/clearance.js";
import { type ToolSet, tool } from "ai";

import { isObject } from "#shared/guards.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { resolveApprovalPolicy } from "#approval/definition.js";
import type { HarnessToolMap } from "#harness/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { isAuthorizationSignal } from "#harness/authorization.js";
import { type ApprovalMemory, evaluateApproval } from "#approval/evaluation.js";
import type { ApprovalDecision } from "#approval/status.js";
import { toModelSchema } from "#tools/schema.js";
import { normalizeToolJsonOutput } from "#execution/tool-port/tool-model-output.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import type { JsonObject } from "#shared/json.js";
import { executeWithToolStub } from "#tool-stubs/execute.js";
import { isTaskPromotion, readTaskPromotionCancel } from "#tools/task-handoff.js";
import { snapshotValue } from "#shared/value-delta.js";

export function buildToolSet(input: {
  readonly describe: (definition: HarnessToolDefinition) => string;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly tools: HarnessToolMap;
}): ToolSet {
  const tools: Record<string, ToolSet[string]> = {};
  const disabled = input.disabledProviderTools;

  for (const definition of input.tools.values()) {
    if (disabled?.has(definition.name)) {
      continue;
    }
    tools[definition.name] = tool({
      description: input.describe(definition),
      inputSchema: toModelSchema(definition.inputSchema, "input"),
      strict: false,
      outputSchema: toModelSchema(definition.outputSchema, "output"),
    });
  }

  return tools as ToolSet;
}

export type RunnableTool = HarnessToolDefinition & {
  readonly execute: NonNullable<HarnessToolDefinition["execute"]>;
};

export function isRunnableTool(
  definition: HarnessToolDefinition | undefined,
): definition is RunnableTool {
  return definition?.execute !== undefined;
}

export function invokeTool(
  definition: RunnableTool,
  input: unknown,
  options: ToolExecuteOptions,
  clearance: Clearance,
): Promise<unknown> | AsyncIterable<unknown> {
  const { execute } = definition;
  let output: unknown;
  try {
    requireClearance(clearance, options.toolCallId);
    output = executeWithToolStub(definition.name, input, options, () => execute(input, options));
  } catch (error) {
    return Promise.reject(error);
  }

  if (isAsyncIterable(output)) {
    return normalizeToolExecuteIterable(output, definition.name, options);
  }

  return Promise.resolve(output).then((value) =>
    normalizeToolExecuteOutput(value, definition.name, options),
  );
}

async function* normalizeToolExecuteIterable(
  output: AsyncIterable<unknown>,
  toolName: string,
  options: ToolExecuteOptions,
): AsyncIterable<unknown> {
  for await (const value of output) {
    yield await normalizeToolExecuteOutput(value, toolName, options);
  }
}

async function normalizeToolExecuteOutput(
  output: unknown,
  toolName: string,
  options: ToolExecuteOptions,
): Promise<unknown> {
  if (isAuthorizationSignal(output)) return output;
  if (isTaskPromotion(output)) {
    try {
      const handoff = normalizeToolJsonOutput({
        boundary: "execute",
        output: output.handoff,
        toolCallId: options.toolCallId,
        toolName,
      }) as JsonObject;
      return { ...output, handoff };
    } catch (error) {
      await Promise.resolve(readTaskPromotionCancel(output)?.()).catch(() => {});
      throw error;
    }
  }
  return normalizeToolJsonOutput({
    boundary: "execute",
    output,
    toolCallId: options.toolCallId,
    toolName,
  });
}

interface ApprovalCall {
  readonly callId: string;
  readonly input: unknown;
  readonly abortSignal?: AbortSignal;
  readonly approvalMemory?: ApprovalMemory;
  readonly recheck?: boolean;
}

export interface GateDecision extends ApprovalDecision {
  readonly clearance?: Clearance;
}

export async function decideApproval(
  definition: HarnessToolDefinition,
  call: ApprovalCall,
): Promise<GateDecision> {
  const decision: ApprovalDecision =
    definition.approval === undefined
      ? { denied: false }
      : await evaluateApproval(
          resolveApprovalPolicy(definition.approval),
          {
            ...buildCallbackContext(),
            abortSignal: call.abortSignal ?? new AbortController().signal,
            callId: call.callId,
            toolInput: isObject(call.input)
              ? call.recheck === true || Object.isFrozen(call.input)
                ? snapshotValue(call.input)
                : call.input
              : undefined,
            toolName: definition.name,
          },
          { memory: call.approvalMemory, recheck: call.recheck },
        );
  if (decision.denied || decision.awaitsPerson === true) return decision;
  return { ...decision, clearance: mintClearance(call.callId, decision.clearedBy) };
}
