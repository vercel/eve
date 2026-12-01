import { defineWorkflowTool } from "eve/tools";
import { STATIONS } from "../lib/stations/catalog.js";
import { stationMessageInput, stationOutput } from "../lib/stations/result.js";

/**
 * Blocking wrapper the orchestrator calls to run the `reviewer` station.
 *
 * @remarks
 * `defineAgent` has no `outputSchema` anymore; `ctx.agent()` takes one per call. The wrapper is
 * named `run_reviewer`, not `reviewer`: the compiler rejects a tool and a local subagent with the
 * same public name. Description and schema come from the station catalog.
 */
export default defineWorkflowTool({
  description: STATIONS.reviewer.description,
  async execute({ message }, ctx) {
    "use workflow";
    const response = await ctx.agent("reviewer").send(message, {
      outputSchema: STATIONS.reviewer.outputSchema,
      signal: ctx.abortSignal,
    });
    return stationOutput("reviewer", await response.result());
  },
  inputSchema: stationMessageInput,
});
