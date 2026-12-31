import "#hosts/register-eve-host.js";
import { decideFor, type DecisionPurpose } from "#ai/decide-core.js";
import type { DecisionOptions, DecisionQuestion, DecisionResult } from "#ai/decision-types.js";

export { decideFor, type DecisionPurpose };

/** Decide typed questions about shared state using eve's model authentication. */
export function decide<const Questions extends Readonly<Record<string, DecisionQuestion>>>(
  options: DecisionOptions<Questions>,
): Promise<DecisionResult<Questions>> {
  return decideFor("custom", options);
}
