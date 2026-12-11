import { defineDynamic } from "eve/tools";
import { noReply } from "eve/tools/no_reply";

import { isBoardSession } from "../lib/tools.ts";

/** Ends a board turn without posting a final reply. Offered only in board sessions. */
export default defineDynamic((ctx) => (isBoardSession(ctx) ? noReply : null));
