import { defineAgent } from "eve";
import { STATIONS, type StationId } from "./catalog.js";

/**
 * Declares a station's subagent from the station catalog.
 *
 * @remarks
 * `tool: false` hides the station from the orchestrator; it calls the station
 * through its `run_<station>` workflow tool, which attaches the output schema
 * per call. The wrapper cannot share the station's name: the compiler rejects
 * a tool and a local subagent with the same public name, even with
 * `tool: false`.
 */
export function defineStationAgent(station: StationId) {
  return defineAgent({
    description: STATIONS[station].description,
    model: STATIONS[station].model,
    tool: false,
  });
}
