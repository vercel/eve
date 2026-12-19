import type { LanguageModel, SystemModelMessage, ToolSet } from "ai";

import type { NativeCompactionPort, ResolvedCoreHost } from "#context/core-host.js";
import { stepCatalog, stepSystem, type StepSource } from "#definitions/harness/stack.js";
import { modelInstructions } from "#execution/model-port/call/request.js";
import { prepareModelTools } from "#execution/model-port/call/tools.js";
import { modelIdentity, resolveBaseModelProfile } from "#execution/model-port/prompt-cache.js";
import type { HarnessSession } from "#harness/types.js";

export type RequestInstructions = string | SystemModelMessage | SystemModelMessage[] | undefined;

export interface RequestPrefix {
  readonly instructions: RequestInstructions;
  readonly tools?: ToolSet;
}

export async function requestPrefix(
  step: StepSource & {
    readonly hostPorts?: ResolvedCoreHost;
    readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId">;
  },
  model: LanguageModel,
  nativeCompaction?: NativeCompactionPort,
): Promise<RequestPrefix> {
  const profile = resolveBaseModelProfile(
    model,
    undefined,
    (nativeCompaction ?? step.hostPorts?.provider.nativeCompaction)?.nativeFor(
      modelIdentity(model),
    ),
  );
  return {
    instructions: modelInstructions({ instructions: await stepSystem(step), profile }),
    tools: await prepareModelTools({
      catalog: await stepCatalog(step),
      profile,
      webSearchProvider: step.hostPorts?.provider.webSearchProvider,
    }),
  };
}
