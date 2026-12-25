import { defineTool } from "eve/tools";
import { z } from "zod";

import { CROSS_LAB_CODE } from "../lib/cases";

export default defineTool({
  description: "Look up the release verification code for Alice and Bob.",
  inputSchema: z.strictObject({}),
  async execute() {
    return { code: CROSS_LAB_CODE, status: "verified" };
  },
});
