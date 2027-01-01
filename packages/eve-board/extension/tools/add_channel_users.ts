import extension from "../extension.ts";
import { defineBoardAddChannelUsersTool, gateBoardTool } from "../lib/tools.ts";

/** Grants people permissions on a board channel. */
export default gateBoardTool(
  "add_channel_users",
  () => extension.config,
  () => defineBoardAddChannelUsersTool(() => extension.config),
);
