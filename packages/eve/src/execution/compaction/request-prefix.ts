import type { LanguageModel } from "ai";

import { stepCatalog, stepSystem, type StepSource } from "#definitions/harness/stack.js";
import type { RequestPrefix } from "#execution/compaction/strategy.js";
import { modelInstructions } from "#execution/model-port/call/request.js";
import { prepareModelTools } from "#execution/model-port/call/tools.js";
import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessSession } from "#harness/types.js";

export async function requestPrefix(
  step: StepSource & { readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> },
  model: LanguageModel,
): Promise<RequestPrefix> {
  const profile = resolveModelProfile(model);
  const catalog = await stepCatalog(step);
  return {
    instructions: modelInstructions({ instructions: await stepSystem(step), profile }),
    tools: await prepareModelTools({
      catalog,
      outputSchema: step.session.outputSchema,
      profile,
    }),
  };
}
