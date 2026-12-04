import type { LanguageModel } from "ai";

import { stepCatalog, stepSystem } from "#definitions/step.js";
import type { RequestPrefix } from "#execution/compaction/strategy.js";
import { modelInstructions } from "#execution/model-port/call/request.js";
import { prepareModelTools } from "#execution/model-port/call/tools.js";
import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import type { Step } from "#execution/step/context.js";

export async function requestPrefix(step: Step, model: LanguageModel): Promise<RequestPrefix> {
  const profile = resolveModelProfile(model);
  return {
    instructions: modelInstructions({ instructions: await stepSystem(step), profile }),
    tools: await prepareModelTools(step, { catalog: await stepCatalog(step), profile }),
  };
}
