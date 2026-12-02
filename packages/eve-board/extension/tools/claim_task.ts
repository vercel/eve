import extension from "../extension.ts";
import { defineBoardClaimTaskTool } from "../lib/tools.ts";

/** Claims a ready board task by ID or from a queue so this session can work and settle it. */
export default defineBoardClaimTaskTool(() => extension.config);
