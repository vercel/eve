import extension from "../extension.ts";
import { defineBoardReactTool, gateBoardTool } from "../lib/tools.ts";

/** Adds or removes a reaction on a board message. */
export default gateBoardTool(
  "react",
  () => extension.config,
  (_ctx, scope) => defineBoardReactTool(() => extension.config, scope),
);
