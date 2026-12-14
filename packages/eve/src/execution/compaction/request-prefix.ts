import type { LanguageModel } from "ai";

import { stepCatalog, stepSystem, type StepSource } from "#definitions/harness/stack.js";
import type { RequestPrefix } from "#execution/compaction/strategy.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { cacheWaitGuidance, modelInstructions } from "#execution/model-port/call/request.js";
import { offersTaskWait, prepareModelTools } from "#execution/model-port/call/tools.js";
import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessSession } from "#harness/types.js";

export async function requestPrefix(
  step: StepSource & { readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> },
  model: LanguageModel,
  reference: RuntimeModelReference,
): Promise<RequestPrefix> {
  const enabled = reference.promptCache?.experimentalCacheAwareWaits;
  const profile = resolveModelProfile(model, enabled ? reference.promptCache : undefined);
  const catalog = await stepCatalog(step);
  const waitGuidance = cacheWaitGuidance(
    profile,
    enabled,
    reference.providerOptions,
    offersTaskWait(catalog),
  );
  return {
    instructions: modelInstructions({
      instructions: await stepSystem(step),
      profile,
      waitGuidance,
    }),
    tools: await prepareModelTools({
      cacheAwareWaits: waitGuidance !== undefined,
      catalog,
      outputSchema: step.session.outputSchema,
      profile,
    }),
  };
}
