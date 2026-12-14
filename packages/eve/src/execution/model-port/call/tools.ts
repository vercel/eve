import type { ToolSet } from "ai";

import type { StepCatalog } from "#shared/step-catalog.js";
import { SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { buildFinalOutputTool } from "#harness/final-output.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import { buildToolSetWithProviderTools } from "#harness/tools.js";
import type { HarnessTool } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { cacheAwareTaskWaitTool } from "#tools/provided/task-wait.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { toModelSchema } from "#tools/schema.js";

export async function prepareModelTools(input: {
  readonly applyCacheBreakpoint?: boolean;
  readonly cacheAwareWaits?: boolean;
  readonly catalog: StepCatalog;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly outputSchema?: JsonObject;
  readonly profile: ModelProfile;
  readonly selectedTools?: Readonly<Record<string, HarnessTool>>;
}): Promise<ToolSet> {
  const { catalog, profile, selectedTools } = input;
  const advertised =
    selectedTools === undefined
      ? catalog.advertised
      : new Map([...catalog.advertised].filter(([name]) => Object.hasOwn(selectedTools, name)));
  const describe =
    selectedTools === undefined
      ? catalog.describe
      : (definition: HarnessToolDefinition) => {
          const selectedDescription = selectedTools[definition.name]?.description;
          return selectedDescription !== undefined && selectedDescription !== definition.description
            ? selectedDescription
            : catalog.describe(definition);
        };
  const modelTools = await buildToolSetWithProviderTools({
    describe,
    disabledProviderTools: input.disabledProviderTools,
    profile,
    tools: advertised,
  });
  const wait = modelTools[TASK_WAIT_TOOL_NAME];
  if (input.cacheAwareWaits && wait && offersTaskWait(catalog)) {
    wait.inputSchema = toModelSchema(cacheAwareTaskWaitTool.inputSchema, "input");
  }
  if (input.outputSchema !== undefined) {
    modelTools[REPLY_TOOL_NAME] = buildFinalOutputTool(input.outputSchema);
  }

  const effectiveTools =
    input.applyCacheBreakpoint !== false && profile.anthropicCache
      ? applyLastToolCacheBreakpoint(modelTools, profile.anthropicCache)
      : modelTools;
  for (const tool of Object.values(effectiveTools)) {
    tool.inputSchema = toModelSchema(tool.inputSchema, "input");
    if (tool.outputSchema !== undefined) {
      tool.outputSchema = toModelSchema(tool.outputSchema, "output");
    }
  }
  return effectiveTools;
}

export function offersTaskWait(catalog: Pick<StepCatalog, "advertised">): boolean {
  return catalog.advertised.get(TASK_WAIT_TOOL_NAME)?.frameworkAction === "task-wait";
}

export function endsTurnTools(catalog: StepCatalog, applies: boolean): EndsTurnTools {
  if (!applies) return new Map();
  return new Map(
    [...catalog.entries].flatMap(([name, definition]) =>
      definition.endsTurn === undefined || definition.endsTurn === false
        ? []
        : [[name, definition.endsTurn] as const],
    ),
  );
}

export function frameworkToolNames(catalog: StepCatalog): ReadonlySet<string> {
  return new Set(
    [
      ...catalog.advertised.values(),
      ...catalog.entries.values(),
      catalog.get(SKILL_ENTRY_NAME),
    ].flatMap((definition) => (definition?.frameworkTool === true ? [definition.name] : [])),
  );
}

export type EndsTurnTools = ReadonlyMap<string, NonNullable<HarnessToolDefinition["endsTurn"]>>;
