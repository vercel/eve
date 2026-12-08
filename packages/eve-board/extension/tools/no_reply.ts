import { noReply } from "eve/tools/no_reply";

import extension from "../extension.ts";
import { gateBoardTool } from "../lib/tools.ts";

/** Ends a board turn without posting a final reply. */
export default gateBoardTool(
  "no_reply",
  () => extension.config,
  () => noReply,
);
