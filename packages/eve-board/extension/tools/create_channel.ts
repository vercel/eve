import extension from "../extension.ts";
import { defineBoardCreateChannelTool, gateBoardTool } from "../lib/tools.ts";

/** Creates a board channel, optionally private. */
export default gateBoardTool(
  "create_channel",
  () => extension.config,
  () => defineBoardCreateChannelTool(() => extension.config),
);
