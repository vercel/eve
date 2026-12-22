import { toErrorMessage } from "#shared/errors.js";

export class DefinitionFailedError extends Error {
  override readonly name = "DefinitionFailedError";
  readonly definition: string;
  constructor(definition: string, error: unknown) {
    super(toErrorMessage(error), { cause: error });
    this.definition = definition;
  }
}
