import { catalogTool } from "../lib/catalog";

/** Lets the agent toggle a checkbox or switch. Not idempotent, unlike the `check` and `uncheck` tools. */
export default catalogTool("toggle");
