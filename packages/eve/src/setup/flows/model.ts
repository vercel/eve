import { isDynamicModelDefinition, type ModelRouting } from "#shared/agent-definition.js";
import { parseModelHelper } from "#shared/model-helper.js";
import { classifyModelRouting, inspectApplication } from "#services/inspect-application.js";

import { readAuthoredModelSelection } from "./model-source-change.js";

interface CurrentAgentModel {
  readonly editable: boolean;
  readonly routing: ModelRouting | null;
}

async function readCurrentAgentModel(appRoot: string): Promise<CurrentAgentModel> {
  try {
    const { compiledState } = await inspectApplication(appRoot);
    const config = compiledState?.agentConfig;
    const model = config?.model;
    const isString = typeof model === "string";
    const authored = isString ? undefined : await readAuthoredModelSelection(appRoot);
    const helper = authored === undefined ? undefined : parseModelHelper(authored)?.helper;
    const routing =
      model === undefined || typeof model === "function" || isDynamicModelDefinition(model)
        ? null
        : classifyModelRouting(model as never, config?.modelOptions?.providerOptions);
    return {
      routing,
      editable: model !== undefined && (isString || helper !== undefined),
    };
  } catch {
    return {
      routing: null,
      editable: false,
    };
  }
}

export async function modelChangeRefusalForUneditableModel(
  appRoot: string,
): Promise<string | null> {
  const { editable, routing } = await readCurrentAgentModel(appRoot);
  if (editable) return null;
  const detail =
    routing?.kind === "external"
      ? `the external provider \`${routing.provider}\``
      : "an SDK model call";
  return `Model is set via ${detail} in agent.ts, not a string literal; /model can't rewrite it. Edit \`model\` in agent.ts.`;
}
