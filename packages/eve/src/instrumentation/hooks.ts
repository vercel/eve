import { createInstrumentationDispatcher } from "#instrumentation/dispatch.js";
import type {
  CreateInstrumentationHooksOptions,
  InstrumentationHooks,
  InstrumentationHooksInput,
} from "#instrumentation/lifecycle.js";

export function createInstrumentationHooks(
  input: InstrumentationHooksInput,
  options: CreateInstrumentationHooksOptions = {},
): InstrumentationHooks {
  return createInstrumentationDispatcher(input, options);
}
