import type { Schema, ToolResultPart } from "ai";

import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import type { ContextAccessor } from "#context/key.js";
import {
  authorizationPendingModelText,
  isAuthorizationPendingModelOutput,
} from "#harness/authorization.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  normalizeToolModelOutput,
  toolModelOutputContext,
  type ToolModelOutputContextOptions,
  type ToolModelOutputValue,
} from "#execution/tool-port/tool-model-output.js";
import { toErrorMessage } from "#shared/errors.js";
import { defaultToolModelOutput } from "#tools/model-output.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { resolveModelSchema } from "#tools/schema.js";

export type ToolCallInputCheck =
  | { readonly kind: "valid"; readonly value: JsonObject }
  | {
      readonly kind: "invalid";
      readonly issues: readonly StandardSchemaV1.Issue[];
      readonly message: string;
    }
  | { readonly kind: "threw"; readonly error: unknown };

export async function checkToolCallInput(
  definition: Pick<HarnessToolDefinition, "inputSchema" | "name">,
  input: unknown,
  callId: string,
): Promise<ToolCallInputCheck> {
  let value: JsonObject;
  try {
    value = resolveToolCallInputObject(input, { callId, toolName: definition.name });
  } catch (error) {
    return invalidInput(definition.name, error);
  }
  let result: Awaited<ReturnType<NonNullable<Schema["validate"]>>>;
  try {
    const schema = resolveModelSchema(definition.inputSchema, "input");
    if (schema?.validate === undefined) return { kind: "valid", value };
    result = await schema.validate(value);
  } catch (error) {
    return { error, kind: "threw" };
  }
  return result.success
    ? { kind: "valid", value: result.value as JsonObject }
    : invalidInput(definition.name, result.error);
}

function invalidInput(toolName: string, error: unknown): ToolCallInputCheck {
  return {
    issues: schemaIssues(error),
    kind: "invalid",
    message: `Invalid input for tool "${toolName}": ${toErrorMessage(error)}`,
  };
}

const TYPE_VALIDATION_ERROR_MARKER = Symbol.for("vercel.ai.error.AI_TypeValidationError");

function schemaIssues(error: unknown): readonly StandardSchemaV1.Issue[] {
  const cause =
    error instanceof Error &&
    (error.name === "AI_TypeValidationError" ||
      Reflect.get(error, TYPE_VALIDATION_ERROR_MARKER) === true)
      ? error.cause
      : undefined;
  return Array.isArray(cause) && cause.every(isIssue)
    ? cause
    : [{ message: toErrorMessage(error) }];
}

function isIssue(value: unknown): value is StandardSchemaV1.Issue {
  return isObject(value) && typeof value.message === "string";
}

export const authoredToolOutputs = /*#__PURE__*/ new WeakSet<object>();
export const skipProjectionOutputs = /*#__PURE__*/ new WeakSet<object>();

export function asErrorModelOutput(projected: ToolModelOutputValue): ToolResultPart["output"] {
  if (projected.type === "error-text") return projected;
  const result: ToolResultPart["output"] =
    projected.type === "text"
      ? { type: "error-text", value: projected.value }
      : projected.type === "json"
        ? { type: "error-json", value: projected.value }
        : {
            type: "error-text",
            value: contentErrorText(projected.value),
          };
  if (authoredToolOutputs.has(projected)) authoredToolOutputs.add(result);
  if (skipProjectionOutputs.has(projected)) skipProjectionOutputs.add(result);
  return result;
}

function contentErrorText(
  parts: Extract<ToolModelOutputValue, { readonly type: "content" }>["value"],
): string {
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  if (text.length > 0) return text;
  return parts
    .flatMap((part) =>
      part.type === "file"
        ? [
            part.filename !== undefined
              ? `[file: ${part.filename} (${part.mediaType})]`
              : `[file: ${part.mediaType}]`,
          ]
        : [],
    )
    .join("\n");
}

export async function toolCallModelOutput(
  ctx: Pick<ContextAccessor, "get" | "set">,
  definition: Pick<HarnessToolDefinition, "name" | "toModelOutput">,
  output: unknown,
  toolCallId: string,
  contextOptions?: ToolModelOutputContextOptions,
): Promise<ToolModelOutputValue> {
  if (isAuthorizationPendingModelOutput(output)) {
    const pending: ToolModelOutputValue = {
      type: "text",
      value: authorizationPendingModelText(output.connections),
    };
    skipProjectionOutputs.add(pending);
    return pending;
  }
  if (definition.toModelOutput !== undefined) {
    const projected = normalizeToolModelOutput({
      output: await definition.toModelOutput(
        output,
        toolModelOutputContext(ctx, definition.name, toolCallId, contextOptions),
      ),
      toolCallId,
      toolName: definition.name,
    });
    authoredToolOutputs.add(projected);
    return projected;
  }
  if (typeof output === "string") return { type: "text", value: output };
  return normalizeToolModelOutput({
    output: defaultToolModelOutput(output),
    toolCallId,
    toolName: definition.name,
  });
}
