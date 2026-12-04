import { contextStorage, type ContextContainer } from "#context/container.js";
import { takeTurnFailure } from "#definitions/intents.js";
import { DefinitionFailedError } from "#definitions/kernel.js";
import { isDynamicModelSelectionError } from "#definitions/model.js";
import { evaluateStepValues, stepCatalog } from "#definitions/step.js";
import type { PolicyPort } from "#harness/ports.js";

export function createExecutionPolicyPort(): PolicyPort {
  return {
    evaluateStepValues,
    stepCatalog,
    takeTurnFailure: () => {
      const ctx = contextStorage.getStore();
      return ctx === undefined ? undefined : takeTurnFailure(ctx as ContextContainer);
    },
    isDefinitionFailure: (error) => error instanceof DefinitionFailedError,
    isModelSelectionError: isDynamicModelSelectionError,
  };
}
