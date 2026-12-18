import extension from "../extension.ts";
import { defineBoardAssignTaskTool } from "../lib/tools.ts";

/** Assigns a task you own to the one actor that may claim it, or opens it to anyone again. */
export default defineBoardAssignTaskTool(() => extension.config);
