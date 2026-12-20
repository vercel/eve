import { asSchema } from "ai";

import { isMcpContentBlockList } from "#connections/runtime/tool-result.js";
import {
  programEntry,
  programInputIssue,
  programSearch,
} from "#execution/catalog/catalog-tools.js";
import { connectionToolOutputSchema } from "#execution/catalog/connection-entry.js";
import { readActiveContextKey } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { programCallKind, splitProgramAgentInput } from "#execution/code-mode/program-calls.js";
import { ProgramCallError } from "#execution/code-mode/sandbox.js";
import type { StepRuntime } from "#execution/core/step-session.js";
import { toJsonValue } from "#harness/call-facts.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { isRunnableTool } from "#harness/tools.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { toModelSchema, toOutputSchema } from "#tools/schema.js";

export interface DurableAdmission {
  readonly checkEntry: (
    catalog: StepCatalog,
    name: string,
    input: unknown,
  ) =>
    | {
        readonly entry: HarnessToolDefinition;
        readonly input: unknown;
        readonly isAgent?: boolean;
        readonly outputSchema?: JsonObject;
      }
    | { readonly code?: string; readonly issue: string };
  readonly formatInputIssue?: (
    catalog: StepCatalog,
    entry: HarnessToolDefinition,
    message: string,
  ) => string;
  readonly search?: (
    catalog: StepCatalog,
    input: unknown,
    ctx: StepRuntime["ctx"],
  ) => Promise<JsonValue>;
  readonly validateOutput?: (
    catalog: StepCatalog,
    name: string,
    entry: HarnessToolDefinition | undefined,
    value: JsonValue,
  ) => Promise<string | undefined>;
}

async function resolveProgramOutputSchema(
  catalog: StepCatalog,
  name: string,
  directSchema: HarnessToolDefinition["outputSchema"],
  output: JsonValue,
): Promise<HarnessToolDefinition["outputSchema"]> {
  if (directSchema !== undefined) return directSchema;
  if (catalog.callable.registry === undefined) return undefined;
  const remote = await connectionToolOutputSchema(
    catalog.callable.registry,
    catalog.callable.connections,
    name,
  );
  if (remote === undefined) return undefined;
  if (
    remote.protocol === "openapi" &&
    (!isObject(output) ||
      typeof output.status !== "number" ||
      output.status < 200 ||
      output.status >= 300 ||
      output.status === 204 ||
      output.status === 205)
  ) {
    return undefined;
  }
  if (remote.protocol === "mcp" && isMcpContentBlockList(output)) {
    return undefined;
  }
  return toOutputSchema(remote.schema);
}

export const programAdmission: DurableAdmission = {
  checkEntry(catalog, name, input) {
    const resolved = programEntry(catalog.callable, name);
    if ("issue" in resolved) return { issue: resolved.issue };
    const kind = programCallKind(resolved.entry);
    const split = kind === "agent" ? splitProgramAgentInput(name, input) : { input };
    if ("issue" in split) return { issue: split.issue };
    return {
      entry: resolved.entry,
      input: split.input,
      isAgent: kind === "agent",
      ...("outputSchema" in split &&
        split.outputSchema !== undefined && { outputSchema: split.outputSchema }),
    };
  },
  formatInputIssue(catalog, entry, message) {
    return programInputIssue(catalog.callable, entry, message);
  },
  async search(catalog, input, ctx) {
    return toJsonValue(await programSearch(catalog.callable, input, ctx));
  },
  async validateOutput(catalog, name, entry, value) {
    const outputSchema = await resolveProgramOutputSchema(
      catalog,
      name,
      entry?.outputSchema,
      value,
    );
    if (outputSchema === undefined) return undefined;
    const schema = asSchema(toModelSchema(outputSchema, "output"));
    const checked = await schema.validate?.(value);
    if (checked === undefined || checked.success) return undefined;
    return `InvalidToolOutput: "${name}" returned a value that doesn't match its output schema: ${toErrorMessage(checked.error)}`;
  },
};

export interface ProgramSearchScope {
  readonly ctx: StepRuntime["ctx"];
  readonly excludedSet: ReadonlySet<string>;
  readonly loadCatalog: () => Promise<StepCatalog>;
}

export const ProgramSearchScopeKey = /*#__PURE__*/ new ContextKey<ProgramSearchScope>(
  "eve.internal.programSearchScope",
);

export async function previewProgramSearch(
  _directory: ToolDirectory,
  input: unknown,
): Promise<JsonValue | undefined> {
  const scope = readActiveContextKey(ProgramSearchScopeKey);
  if (scope === undefined) return undefined;
  if (scope.excludedSet.has(SEARCH_TOOL_NAME)) {
    throw new ProgramCallError(`"${SEARCH_TOOL_NAME}" is not available in this call.`);
  }
  const catalog = await scope.loadCatalog();
  const searchEntry = catalog.get(SEARCH_TOOL_NAME);
  if (
    searchEntry !== undefined &&
    searchEntry.approval !== undefined &&
    isRunnableTool(searchEntry)
  ) {
    return undefined;
  }
  try {
    return toJsonValue(await programSearch(catalog.callable, input, scope.ctx));
  } catch (error) {
    throw new ProgramCallError(toErrorMessage(error));
  }
}
