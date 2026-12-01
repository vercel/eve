import { catalogTool } from "../lib/catalog";

/** Lets the agent find elements by role, name, value, or text without taking a full snapshot, returning matches with fresh refs. */
export default catalogTool("find");
