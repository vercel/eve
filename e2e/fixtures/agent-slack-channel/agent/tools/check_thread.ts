import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";

import { waitForAnyEdit } from "../lib/edits";

export default defineTool({
  description: "Checks the Slack thread for changes before answering.",
  inputSchema: z.object({}),
  approval: never(),
  async execute() {
    const edited = await waitForAnyEdit(20_000);
    // The hook has run; give its delivery a moment to reach the session inbox.
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { edited };
  },
});
