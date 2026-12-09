import { defineSandbox } from "#public/definitions/sandbox.js";
import { DefaultSandbox } from "#sandbox/providers/default.js";

export const environment = DefaultSandbox.environment();
export default defineSandbox(() => environment.open());
