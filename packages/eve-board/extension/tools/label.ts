import extension from "../extension.ts";
import { defineBoardLabelTool, gateBoardTool } from "../lib/tools.ts";

/** Sets or unsets labels on a board message or thread. */
export default gateBoardTool(
  "label",
  () => extension.config,
  (_ctx, scope) => defineBoardLabelTool(() => extension.config, scope),
);
