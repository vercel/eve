import { defineTool } from "eve/tools";
import { z } from "zod";

import { buildAuditPacket } from "../lib/packets";

export default defineTool({
  description: "Retrieve Section Alpha of the quarterly release audit packet.",
  inputSchema: z.strictObject({}),
  async execute() {
    return buildAuditPacket("alpha");
  },
});
