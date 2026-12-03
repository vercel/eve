import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
  type WorkflowToolEntryPoint,
} from "#tools/workflow-definition.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { isInProcessCompile } from "#internal/in-process-compile-scope.js";
import { TASK_ID_INPUT, withTaskIdSchema } from "#execution/tasks/task-id-input.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { isDisabledToolSentinel } from "#tools/definition.js";
import { isWebSearchToolDefinition } from "#tools/provided/web-search.js";
import {
  WEB_SEARCH_FALLBACK_PROVIDERS,
  WEB_SEARCH_PROVIDERS,
  type WebSearchSelection,
} from "#shared/web-search.js";
import {
  expectBoolean,
  expectFunction,
  expectObjectRecord,
  expectOnlyKnownKeys,
  expectString,
} from "#internal/authored-module.js";
import type { InternalToolDefinition, ToolExecuteFn } from "#tools/definition.js";
import { readToolBehavior, type CompiledToolBehavior } from "#tools/behavior.js";
import {
  readWorkflowProgramOptions,
  type WorkflowProgramOptions,
} from "#tools/workflow-program-input.js";
import {
  serializeInputSchema,
  serializeModelInputSchema,
  serializeOutputSchema,
  toInputSchema,
  type ToolSchemaSource,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";
import { normalizeApproval } from "#internal/authored-definition/approval.js";
import { assertDynamicSentinelKeys, isDynamicSentinel } from "#dynamic/definition.js";

type NormalizedAuthoredTool = Readonly<
  Omit<InternalToolDefinition, "name"> & {
    readonly behavior?: CompiledToolBehavior;
    readonly execute?: ToolExecuteFn;
    readonly hasApproval: boolean;
    readonly hasExecute: boolean;
    readonly hasModelOutputProjection: boolean;
    readonly modelInputSchema: JsonObject;
    readonly workflow?: CompiledWorkflowEntry;
    readonly workflowProgram?: WorkflowProgramOptions;
  }
>;

interface CompiledWorkflowEntry {
  readonly entryPoint: WorkflowToolEntryPoint;
  readonly workflowId: string;
}
type MutableNormalizedAuthoredTool = {
  -readonly [K in keyof NormalizedAuthoredTool]: NormalizedAuthoredTool[K];
};

type NormalizedToolEntry =
  | { readonly kind: "tool"; readonly definition: NormalizedAuthoredTool }
  | { readonly kind: "disabled" }
  | { readonly kind: "web-search-tool"; readonly selection: WebSearchSelection }
  | { readonly kind: "dynamic-tool" };

export function normalizeToolDefinition(value: unknown, message: string): NormalizedToolEntry {
  if (isDynamicSentinel(value)) {
    assertDynamicSentinelKeys(value, message);
    return { kind: "dynamic-tool" };
  }
  if (isDisabledToolSentinel(value)) {
    return { kind: "disabled" };
  }
  if (isWebSearchToolDefinition(value)) {
    const record = expectObjectRecord(value, message);
    if (record.deferred !== undefined) {
      throw new Error(
        `${message} Provider tools can't be deferred: the provider has to see their definition. Remove "deferred".`,
      );
    }
    expectOnlyKnownKeys(record, ["fallback", "kind", "provider"], message);
    const provider = expectOneOf(record.provider, WEB_SEARCH_PROVIDERS, "provider", message);
    if (record.fallback === undefined) {
      return { kind: "web-search-tool", selection: { provider } };
    }
    if (provider !== "native") {
      throw new Error(
        `${message} "fallback" applies only to provider "native"; provider "${provider}" serves every AI Gateway model.`,
      );
    }
    const fallback = expectOneOf(
      record.fallback,
      WEB_SEARCH_FALLBACK_PROVIDERS,
      "fallback",
      message,
    );
    return { kind: "web-search-tool", selection: { fallback, provider } };
  }

  const record = expectObjectRecord(value, message);
  const workflow = isWorkflowToolDefinition(value)
    ? readCompiledWorkflowEntry(record, message)
    : undefined;
  if (workflow === undefined && readWorkflowFunctionId(record.execute) !== undefined) {
    throw new Error(
      `${message} Workflow executors require defineWorkflowTool() from "eve/tools". Replace defineTool() or the bare tool object with defineWorkflowTool().`,
    );
  }
  if (
    workflow !== undefined &&
    workflow.entryPoint !== "execute" &&
    record.endsTurn !== undefined
  ) {
    throw new Error(
      `${message} "endsTurn" applies only to execute(); task() calls return a receipt and serve() calls settle later, so they can't end the turn.`,
    );
  }
  expectOnlyKnownKeys(
    record,
    [
      "availableInSubagents",
      "deferred",
      "endsTurn",
      "label",
      "auth",
      "description",
      "execute",
      "inputSchema",
      "approval",
      "outputSchema",
      "toModelOutput",
      ...(workflow === undefined ? [] : [workflow.entryPoint]),
    ],
    message,
  );
  const inputSchema =
    record.inputSchema === undefined
      ? null
      : serializeInputSchema(record.inputSchema as ToolSchemaSource);
  if (workflow?.entryPoint === "serve") assertNoOwnTaskIdInput(inputSchema, message);
  const outputSchema = serializeOutputSchema(record.outputSchema as ToolSchemaSource | undefined);
  const behavior = readToolBehavior(value);
  const workflowProgram = readWorkflowProgramOptions(value);
  const hasExecute = workflow !== undefined || record.execute !== undefined;
  if (!hasExecute && behavior?.handling?.kind !== "dispatch") {
    expectFunction(record.execute, `${message} Expected an "execute" function.`);
  }
  const definition: MutableNormalizedAuthoredTool = {
    availableInSubagents:
      record.availableInSubagents === undefined
        ? undefined
        : expectBoolean(record.availableInSubagents, message),
    deferred: record.deferred === undefined ? undefined : expectBoolean(record.deferred, message),
    description: expectString(
      record.description,
      `${message} Expected "description" to be a string; the model reads it to decide when to call the tool.`,
    ),
    endsTurn:
      record.endsTurn === undefined || typeof record.endsTurn === "boolean"
        ? record.endsTurn
        : (expectFunction(record.endsTurn, message) as (
            output: unknown,
          ) => boolean | Promise<boolean>),
    hasApproval: record.approval !== undefined,
    hasExecute,
    hasModelOutputProjection: record.toModelOutput !== undefined,
    inputSchema,
    modelInputSchema: modelInputSchemaOf(
      record.inputSchema,
      workflow?.entryPoint === "serve" || behavior?.handling?.kind === "dispatch",
    ),
  };
  if (behavior !== undefined) {
    definition.behavior = behavior;
  }
  if (workflowProgram !== undefined) {
    definition.workflowProgram = workflowProgram;
  }
  if (workflow !== undefined) {
    definition.workflow = workflow;
  } else if (hasExecute) {
    definition.execute = expectFunction(record.execute, message) as ToolExecuteFn;
  }
  if (outputSchema !== undefined) {
    definition.outputSchema = outputSchema;
  }

  if (record.label !== undefined && record.label !== false) {
    const label = expectObjectRecord(record.label, message);
    expectOnlyKnownKeys(label, ["start", "complete", "delta"], message);
    expectFunction(label.start, message);
    if (label.complete !== undefined) expectFunction(label.complete, message);
    if (label.delta !== undefined) expectFunction(label.delta, message);
  }

  if (record.approval !== undefined) {
    normalizeApproval(record.approval, message);
  }

  if (record.toModelOutput !== undefined) {
    expectFunction(record.toModelOutput, message);
  }

  if (record.auth !== undefined) {
    const auth = expectObjectRecord(record.auth, message);
    expectFunction(auth.getToken, message);
  }

  return {
    kind: "tool",
    definition,
  };
}

function readCompiledWorkflowEntry(
  record: Record<string, unknown>,
  message: string,
): CompiledWorkflowEntry {
  const [entryPoint] = readWorkflowToolEntryPoints(record);
  const fn = entryPoint === undefined ? undefined : record[entryPoint];
  let workflowId = typeof fn === "function" ? readWorkflowFunctionId(fn) : undefined;
  if (workflowId === undefined && typeof fn === "function" && isInProcessCompile()) {
    workflowId = `in-process-workflow:${entryPoint}:${message}`;
  }
  if (entryPoint === undefined || workflowId === undefined) {
    throw new Error(
      `${message} defineWorkflowTool() requires a compiled workflow executor. Start execute, task, or serve with "use workflow" and export defineWorkflowTool() as the default export of a static tool module.`,
    );
  }
  return { entryPoint, workflowId };
}

function modelInputSchemaOf(source: unknown, serve: boolean): JsonObject {
  const schema = toInputSchema(source as ToolSchemaSource | undefined) ?? UNSPECIFIED_INPUT_SCHEMA;
  return serializeModelInputSchema(serve ? withTaskIdSchema(schema) : schema);
}

export function assertNoOwnTaskIdInput(inputSchema: JsonObject | null, message: string): void {
  const properties = inputSchema?.properties;
  if (!isObject(properties) || !(TASK_ID_INPUT in properties)) return;
  throw new Error(
    `${message} inputSchema declares "${TASK_ID_INPUT}", which eve adds to a serve tool's model input to send a call to a running task. Rename the field.`,
  );
}

function expectOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  message: string,
): T {
  const text = expectString(value, message);
  if (!(allowed as readonly string[]).includes(text)) {
    throw new Error(`${message} Expected "${field}" to be one of: ${allowed.join(", ")}.`);
  }
  return text as T;
}
