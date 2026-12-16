import extension from "../extension.ts";
import { defineBoardCreateChannelTool } from "../lib/tools.ts";

/** Creates a board channel, optionally private. */
export default defineBoardCreateChannelTool(() => extension.config);
