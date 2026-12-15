export { auto } from "#models/auto.js";

export type { AutoConfig } from "#models/auto.js";
export type { EveLanguageModel } from "#shared/agent-definition.js";
export { type DefinedModel, defineModel, type ModelDefinition } from "#models/definition.js";
export {
  defineDynamic,
  type DynamicModelResult,
  type ModelSelection,
} from "#definitions/authoring/model.js";
export type {
  DynamicKey,
  DynamicLifetime,
  DynamicModelContext,
  DynamicOptions,
  DynamicSentinel,
  DynamicTurn,
  Memo,
  Occurrence,
  SessionFrame,
} from "#dynamic/definition.js";
