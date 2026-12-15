import extension from "../extension.ts";
import { defineBoardTasksTool } from "../lib/tools.ts";

/** Lists board tasks, oldest first, with their state, holder, owner, assignee, and dependencies. */
export default defineBoardTasksTool(() => extension.config);
