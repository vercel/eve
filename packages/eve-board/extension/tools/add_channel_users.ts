import extension from "../extension.ts";
import { defineBoardAddChannelUsersTool } from "../lib/tools.ts";

/** Grants people permissions on a board channel. */
export default defineBoardAddChannelUsersTool(() => extension.config);
