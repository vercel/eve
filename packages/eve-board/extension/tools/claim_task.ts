import extension from "../extension.ts";
import { defineBoardClaimTaskTool, gateBoardTool } from "../lib/tools.ts";

/** Claims a ready board task by ID or from a queue so this session can work and settle it. */
export default gateBoardTool(
  "claim_task",
  () => extension.config,
  () => defineBoardClaimTaskTool(() => extension.config),
);
