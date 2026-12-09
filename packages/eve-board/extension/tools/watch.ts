import extension from "../extension.ts";
import { defineBoardWatchTool } from "../lib/tools.ts";

/** Creates a board watch, or updates an existing watch in place when `id` is provided. */
export default defineBoardWatchTool(() => extension.config);
