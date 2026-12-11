import type { asSchema as AsSchemaFn, TypeValidationError as TypeValidationErrorClass } from "ai";

import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import {
  authorizationPendingModelText,
  isAuthorizationPendingModelOutput,
} from "#harness/authorization.js";
import { resolveToolCallInputObject } from "#execution/tool-port/coordination.js";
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
import { toModelSchema } from "#tools/schema.js";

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
  const { asSchema, TypeValidationError } = await import("ai");
  let result: Awaited<ReturnType<NonNullable<ReturnType<typeof AsSchemaFn>["validate"]>>>;
  try {
    const schema = asSchema(toModelSchema(definition.inputSchema, "input"));
    if (schema.validate === undefined) return { kind: "valid", value };
    result = await schema.validate(value);
  } catch (error) {
    return { error, kind: "threw" };
  }
  return result.success
    ? { kind: "valid", value: result.value as JsonObject }
    : invalidInput(definition.name, result.error, TypeValidationError);
}

function invalidInput(
  toolName: string,
  error: unknown,
  typeValidationError?: typeof TypeValidationErrorClass,
): ToolCallInputCheck {
  return {
    issues: schemaIssues(error, typeValidationError),
    kind: "invalid",
    message: `Invalid input for tool "${toolName}": ${toErrorMessage(error)}`,
  };
}

function schemaIssues(
  error: unknown,
  typeValidationError?: typeof TypeValidationErrorClass,
): readonly StandardSchemaV1.Issue[] {
  const cause = typeValidationError?.isInstance(error) ? error.cause : undefined;
  return Array.isArray(cause) && cause.every(isIssue)
    ? cause
    : [{ message: toErrorMessage(error) }];
}

function isIssue(value: unknown): value is StandardSchemaV1.Issue {
  return isObject(value) && typeof value.message === "string";
}

export async function toolCallModelOutput(
  definition: Pick<HarnessToolDefinition, "name" | "toModelOutput">,
  output: unknown,
  toolCallId: string,
  contextOptions?: ToolModelOutputContextOptions,
): Promise<ToolModelOutputValue> {
  if (isAuthorizationPendingModelOutput(output)) {
    return { type: "text", value: authorizationPendingModelText(output.connections) };
  }
  if (definition.toModelOutput !== undefined) {
    return normalizeToolModelOutput({
      output: await definition.toModelOutput(
        output,
        toolModelOutputContext(definition.name, toolCallId, contextOptions),
      ),
      toolCallId,
      toolName: definition.name,
    });
  }
  if (typeof output === "string") return { type: "text", value: output };
  return normalizeToolModelOutput({
    output: defaultToolModelOutput(output),
    toolCallId,
    toolName: definition.name,
  });
}
