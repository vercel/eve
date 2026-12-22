import extension from "../extension.ts";
import { defineBoardCancelScheduleTool, gateBoardTool } from "../lib/tools.ts";

/** Cancels a scheduled board message. */
export default gateBoardTool(
  "cancel_schedule",
  () => extension.config,
  () => defineBoardCancelScheduleTool(() => extension.config),
);
