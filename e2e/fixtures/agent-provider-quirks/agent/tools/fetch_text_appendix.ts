import { defineTool } from "eve/tools";
import { z } from "zod";

import { buildEvidenceProse } from "../lib/media";

export default defineTool({
  description: "Retrieve the large text appendix for the release readiness audit.",
  inputSchema: z.strictObject({}),
  async execute() {
    return buildEvidenceProse("appendix");
  },
});
