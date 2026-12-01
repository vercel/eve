import { defineWorkflowTool } from "eve/tools";
import { STATIONS } from "../lib/stations/catalog.js";
import { stationMessageInput, stationOutput } from "../lib/stations/result.js";

/**
 * Blocking wrapper the orchestrator calls to run the `researcher` station.
 *
 * @remarks
 * `defineAgent` has no `outputSchema` anymore; `ctx.agent()` takes one per call. The wrapper is
 * named `run_researcher`, not `researcher`: the compiler rejects a tool and a local subagent with
 * the same public name. Description and schema come from the station catalog.
 */
export default defineWorkflowTool({
  description: STATIONS.researcher.description,
  async execute({ message }, ctx) {
    "use workflow";
    const response = await ctx.agent("researcher").send(message, {
      outputSchema: STATIONS.researcher.outputSchema,
      signal: ctx.abortSignal,
    });
    return stationOutput("researcher", await response.result());
  },
  inputSchema: stationMessageInput,
});
