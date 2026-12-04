import type { ToolSet } from "ai";

import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import {
  resolveWebSearchBackend,
  resolveWebSearchProviderTool,
} from "#execution/model-port/provider-tools.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { buildFinalOutputTool } from "#harness/final-output.js";
import type { Step } from "#harness/step/context.js";
import { endsTurnTools, frameworkToolNames, type EndsTurnTools } from "#harness/step/response.js";
import { buildToolSet } from "#harness/tools.js";
import type { HarnessToolMap } from "#harness/types.js";
import { createLogger } from "#internal/logging.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { toModelSchema } from "#tools/schema.js";

export { endsTurnTools, frameworkToolNames, type EndsTurnTools };

const log = createLogger("harness.tools");

export async function buildToolSetWithProviderTools(input: {
  readonly describe: (definition: HarnessToolDefinition) => string;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly profile: ModelProfile;
  readonly tools: HarnessToolMap;
}): Promise<ToolSet> {
  const disabled = input.disabledProviderTools;
  const tools: ToolSet = { ...buildToolSet(input) };

  for (const definition of input.tools.values()) {
    const handling = definition.behavior?.handling;
    if (
      handling?.kind === "provider-tool" &&
      definition.execute === undefined &&
      !disabled?.has(definition.name)
    ) {
      const backend = resolveWebSearchBackend(input.profile, handling);
      if (backend === null) {
        log.debug("model has no web search backend; leaving the tool out", {
          gateway: input.profile.gateway,
          modelProvider: input.profile.provider,
          searchProvider: handling.provider,
          tool: definition.name,
        });
        delete tools[definition.name];
      } else {
        tools[definition.name] = await resolveWebSearchProviderTool(backend);
      }
    }
  }

  return tools;
}

export async function prepareModelTools(
  step: Step,
  input: {
    readonly catalog: StepCatalog;
    readonly disabledProviderTools?: ReadonlySet<string>;
    readonly profile: ModelProfile;
  },
): Promise<ToolSet> {
  const { catalog, profile } = input;
  const modelTools = await buildToolSetWithProviderTools({
    describe: catalog.describe,
    disabledProviderTools: input.disabledProviderTools,
    profile,
    tools: catalog.advertised,
  });
  if (step.session.outputSchema !== undefined) {
    modelTools[REPLY_TOOL_NAME] = buildFinalOutputTool(step.session.outputSchema);
  }

  const effectiveTools = profile.anthropicCache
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
