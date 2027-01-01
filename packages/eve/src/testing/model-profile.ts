import type { LanguageModel } from "ai";

import { nativeCompactionFor } from "#execution/model-port/model-profile.js";
import {
  modelIdentity,
  resolveBaseModelProfile,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import type { AgentPromptCacheDefinition } from "#shared/agent-definition.js";

export type { ModelProfile };

export function resolveModelProfile(
  model: LanguageModel,
  promptCache?: AgentPromptCacheDefinition,
): ModelProfile {
  return resolveBaseModelProfile(model, promptCache, nativeCompactionFor(modelIdentity(model)));
}
