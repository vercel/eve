import extension from "../extension.ts";
import { defineBoardReleaseTaskTool, gateBoardTool, holdsSessionTask } from "../lib/tools.ts";

/** Releases a task claimed with `claim_task` back to the queue as ready. Offered only while the session holds one. */
export default gateBoardTool(
  "release_task",
  () => extension.config,
  () => (holdsSessionTask() ? defineBoardReleaseTaskTool(() => extension.config) : null),
);
