import { defineTool } from "eve/tools";
import { z } from "zod";
import { cancelSchedule } from "../lib/schedule-state.js";

export default defineTool({
  description: "Cancel a previously armed Board check-in schedule by its ID.",
  inputSchema: z.object({
    id: z.string().min(1),
  }),
  async execute(input) {
    return cancelSchedule(input.id);
  },
});
