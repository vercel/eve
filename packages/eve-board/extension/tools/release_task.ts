import { defineDynamic } from "eve/tools";

import extension from "../extension.ts";
import { defineBoardReleaseTaskTool, holdsSessionTask } from "../lib/tools.ts";

/** Releases a task claimed with `claim_task` back to the queue as ready. Offered only while the session holds one. */
export default defineDynamic(() =>
  holdsSessionTask() ? defineBoardReleaseTaskTool(() => extension.config) : null,
);
