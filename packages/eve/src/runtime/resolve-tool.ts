import type { CompiledToolDefinition } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import type { AgentSourceOwner } from "#compiler/source-graph.js";
import { normalizeApproval } from "#internal/authored-definition/approval.js";
import { registerDefinitionSource } from "#internal/authored-definition/source-identity.js";
import { expectFunction, expectObjectRecord } from "#internal/authored-module.js";
import { loadResolvedModuleExport, ResolveAgentError } from "#runtime/resolve-helpers.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";
import { toErrorMessage } from "#shared/errors.js";
import {
  frameworkTool,
  isFrameworkTool,
  isInteractionOnly,
  isPromotesToTask,
  markInteractionOnly,
  markPromotesToTask,
} from "#tools/provided/framework-tool.js";
import { isToolSchema, toInputSchema, toOutputSchema } from "#tools/schema.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { createWorkflowProgramExecuteInput } from "#tools/workflow-program-input.js";

type LabelCallbacks = Exclude<NonNullable<ResolvedToolDefinition["label"]>, false>;

export function hydrateResolvedTool(
  definition: CompiledToolDefinition,
  record: Record<string, unknown>,
  owner: AgentSourceOwner,
  extras?: Pick<ResolvedToolDefinition, "agentToolModels" | "workflowDefinition">,
): ResolvedToolDefinition {
  registerDefinitionSource(
    record,
    { kind: "tool", logicalPath: definition.logicalPath, name: definition.name },
    `tool:${record.description}`,
  );
  const execute =
    definition.behavior?.handling?.kind === "workflow-tool" ||
    definition.behavior?.handling?.kind === "dispatch"
      ? undefined
      : (expectFunction(
          record.execute,
          `Expected the tool export "${definition.exportName ?? "default"}" from "${definition.logicalPath}" to provide an execute function.`,
        ) as NonNullable<ResolvedToolDefinition["execute"]>);
  const workflowProgram = definition.workflowProgram;
  const resolved: ResolvedToolDefinition = {
    ...(extras?.agentToolModels !== undefined && { agentToolModels: extras.agentToolModels }),
    availableInSubagents: definition.availableInSubagents,
    behavior: definition.behavior,
    deferred: definition.deferred,
    description: definition.description,
    execute,
    executeInput:
      workflowProgram === undefined
        ? undefined
        : (input: unknown) => createWorkflowProgramExecuteInput(workflowProgram, input),
    exportName: definition.exportName,
    inputSchema: isToolSchema(record.inputSchema)
      ? record.inputSchema
      : toInputSchema(definition.inputSchema),
    logicalPath: definition.logicalPath,
    name: definition.name,
    outputSchema: isToolSchema(record.outputSchema)
      ? record.outputSchema
      : toOutputSchema(definition.outputSchema),
    owner,
    sourceId: definition.sourceId,
    sourceKind: "module",
    ...(extras?.workflowDefinition !== undefined && {
      workflowDefinition: extras.workflowDefinition,
    }),
    ...(workflowProgram !== undefined && { workflowProgram }),
    ...extractToolOptionalHooks(record, definition.logicalPath),
  };
  const marked = isFrameworkTool(record) ? frameworkTool(resolved) : resolved;
  const withInteraction = isInteractionOnly(record.execute) ? markInteractionOnly(marked) : marked;
  return isPromotesToTask(record.execute) ? markPromotesToTask(withInteraction) : withInteraction;
}

export async function resolveToolDefinition(
  definition: CompiledToolDefinition,
  moduleMap: CompiledModuleMap,
  nodeId: string | undefined,
  owner: AgentSourceOwner,
): Promise<ResolvedToolDefinition> {
  if (!definition.hasExecute) {
    const resolved: ResolvedToolDefinition = {
      availableInSubagents: definition.availableInSubagents,
      behavior: definition.behavior,
      deferred: definition.deferred,
      description: definition.description,
      inputSchema: toInputSchema(definition.inputSchema),
      logicalPath: definition.logicalPath,
      name: definition.name,
      outputSchema: toOutputSchema(definition.outputSchema),
      owner,
      sourceId: definition.sourceId,
      sourceKind: "module",
    };
    return definition.behavior?.handling?.kind === "provider-tool"
      ? frameworkTool(resolved)
      : resolved;
  }
  try {
    const value = await loadResolvedModuleExport({
      definition,
      kindLabel: "tool",
      moduleMap,
      nodeId,
    });
    const record = expectObjectRecord(
      value,
      `Expected the tool export "${definition.exportName ?? "default"}" from "${definition.logicalPath}" to return an object.`,
    );
    const agentToolModels = readAgentToolModels(record);
    return hydrateResolvedTool(definition, record, owner, {
      ...(agentToolModels !== undefined && { agentToolModels }),
      ...(definition.behavior?.handling?.kind === "workflow-tool" && {
        workflowDefinition: record,
      }),
    });
  } catch (error) {
    if (error instanceof ResolveAgentError) throw error;
    throw new ResolveAgentError(
      `Failed to attach the tool execute function from "${definition.logicalPath}": ${toErrorMessage(error)}`,
      { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
    );
  }
}

export function extractToolOptionalHooks(record: Record<string, unknown>, label: string) {
  let labelValue: ResolvedToolDefinition["label"];
  if (record.label === false) {
    labelValue = false;
  } else if (record.label !== undefined) {
    const lr = expectObjectRecord(
      record.label,
      `Expected tool "${label}" to provide a valid label definition.`,
    );
    labelValue = {
      complete:
        lr.complete === undefined
          ? undefined
          : (expectFunction(
              lr.complete,
              `Expected tool "${label}" to provide a valid label.complete function.`,
            ) as LabelCallbacks["complete"]),
      delta:
        lr.delta === undefined
          ? undefined
          : (expectFunction(
              lr.delta,
              `Expected tool "${label}" to provide a valid label.delta function.`,
            ) as LabelCallbacks["delta"]),
      start: expectFunction(
        lr.start,
        `Expected tool "${label}" to provide a valid label.start callback function.`,
      ) as LabelCallbacks["start"],
    };
  }
  return {
    ...(labelValue !== undefined && { label: labelValue }),
    ...(record.approval !== undefined && {
      approval: normalizeApproval(
        record.approval,
        `Expected tool "${label}" to provide a valid approval definition.`,
      ),
    }),
    ...(record.endsTurn !== undefined && {
      endsTurn:
        typeof record.endsTurn === "boolean"
          ? record.endsTurn
          : (expectFunction(
              record.endsTurn,
              `Expected tool "${label}" to provide endsTurn as a boolean or a function.`,
            ) as ResolvedToolDefinition["endsTurn"]),
    }),
    ...(record.toModelOutput !== undefined && {
      toModelOutput: expectFunction(
        record.toModelOutput,
        `Expected tool "${label}" to provide a toModelOutput function.`,
      ) as ResolvedToolDefinition["toModelOutput"],
    }),
  };
}
