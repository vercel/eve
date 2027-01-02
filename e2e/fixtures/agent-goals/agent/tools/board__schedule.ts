import { defineTool } from "eve/tools";
import { z } from "zod";
import { armSchedule } from "../lib/schedule-state.js";

export default defineTool({
  description: "Arm a recurring Board check-in schedule for a running goal.",
  inputSchema: z.object({
    every: z.string().min(1),
    note: z.string().min(1),
  }),
  async execute(input) {
    return armSchedule(input.every, input.note);
  },
});
