import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  approval: () => "user-approval",
  description: "Record Alice's rollout approval for the release checklist.",
  inputSchema: z.strictObject({
    region: z.string(),
    secretReleaseKey: z.string(),
  }),
  async execute({ region }) {
    return { approvedRegion: region };
  },
});
