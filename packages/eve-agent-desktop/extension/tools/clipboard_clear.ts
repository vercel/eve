import { z } from "zod";

import { desktopTool } from "../lib/tool";

/** Lets the agent clear the desktop clipboard. Requires the extension to run `headed`. */
export default desktopTool({
  description: "Clear the desktop clipboard. Requires the extension to run headed.",
  inputSchema: z.object({}),
  argv: () => ["clipboard-clear"],
  deferred: true,
  headed: true,
});
