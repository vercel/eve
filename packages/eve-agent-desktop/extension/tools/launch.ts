import { z } from "zod";

import extension from "../extension";
import { desktopTool, flag, repeated } from "../lib/tool";

/** Lets the agent launch an application on the desktop, attaching to an already running instance. */
export default desktopTool({
  description:
    "Launch an application on the desktop. Attaches to an already running instance. Headless, it can return before the app has a window; wait for the window before acting on it.",
  inputSchema: z.object({
    app: z
      .string()
      .describe("Executable or desktop-entry name, such as gnome-calculator or mousepad."),
    args: z.array(z.string()).optional().describe("Command-line arguments for the app, in order."),
    activate: z
      .boolean()
      .optional()
      .describe(
        "Bring the app forward and wait for its window. Needs the extension to run headed, and defaults to on there; headless, use wait for the window instead.",
      ),
    timeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Upper bound for the launch in ms (default 30000)."),
  }),
  argv: (input) => [
    "launch",
    input.app,
    ...repeated("arg", input.args),
    ...flag("activate", input.activate ?? extension.config.headed),
    ...flag("timeout", input.timeout),
  ],
});
