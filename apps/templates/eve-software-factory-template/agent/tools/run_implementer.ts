import { defineWorkflowTool } from "eve/tools";
import { STATIONS } from "../lib/stations/catalog.js";
import { implementationMessage } from "../lib/stations/implementation-message.js";
import { stationMessageInput, stationOutput } from "../lib/stations/result.js";

/**
 * Blocking wrapper the orchestrator calls to run the `implementer` station.
 *
 * @remarks
 * `defineAgent` has no `outputSchema` anymore; `ctx.agent()` takes one per call. The wrapper is
 * named `run_implementer`, not `implementer`: the compiler rejects a tool and a local subagent
 * with the same public name. Description and schema come from the station catalog.
 */
export default defineWorkflowTool({
  description: STATIONS.implementer.description,
  async execute({ message }, ctx) {
    "use workflow";
    const input = await implementationMessage(message, ctx);
    const response = await ctx.agent("implementer").send(input, {
      outputSchema: STATIONS.implementer.outputSchema,
      signal: ctx.abortSignal,
    });
    return stationOutput("implementer", await response.result());
  },
  inputSchema: stationMessageInput,
});
