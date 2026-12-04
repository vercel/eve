import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardReleaseTaskTool, holdsTask } from "../lib/tools.ts";

/** Releases the task the session holds back to the queue as ready. Offered only while the session holds a task. */
export default defineDynamic((ctx) =>
  holdsTask(ctx) ? defineBoardReleaseTaskTool(() => extension.config) : null,
);
