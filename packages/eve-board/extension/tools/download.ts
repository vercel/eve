import extension from "../extension.ts";
import { defineBoardDownloadTool, gateBoardTool } from "../lib/tools.ts";

/** Downloads a board thread attachment into the sandbox. */
export default gateBoardTool(
  "download",
  () => extension.config,
  (_ctx, scope) => defineBoardDownloadTool(() => extension.config, scope),
);
