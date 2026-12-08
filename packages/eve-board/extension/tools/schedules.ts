import extension from "../extension.ts";
import { defineBoardSchedulesTool, gateBoardTool } from "../lib/tools.ts";

/** Lists pending scheduled board messages. */
export default gateBoardTool(
  "schedules",
  () => extension.config,
  () => defineBoardSchedulesTool(() => extension.config),
);
