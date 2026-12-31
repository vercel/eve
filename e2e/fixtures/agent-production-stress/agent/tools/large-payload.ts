import { defineTool } from "eve/tools";
import { z } from "zod";

import { buildLargeJsonPayload } from "../lib/scenarios";

export default defineTool({
  description: "Returns a deterministic structured JSON payload for long-horizon compaction runs.",
  inputSchema: z.object({
    payloadId: z.string().describe("Identifier for the payload packet."),
  }),
  execute(input) {
    return buildLargeJsonPayload(input.payloadId);
  },
});
