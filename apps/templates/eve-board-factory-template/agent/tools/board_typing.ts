import { defineTool } from "eve/tools";
import { z } from "zod";
import { factory } from "../../app/api/board/[[...path]]/factory.ts";
import { agentBoard, threadOf } from "../lib/board.ts";

// Narrow factory adapter for live thread status in Slack: @eve/board sends typing from its channel
// lifecycle, while this factory receives wakes on eveChannel. Always targets this session's thread.
export default defineTool({
  description:
    'Show a short live status in the current board thread (and mirrored Slack thread) while you work, e.g. "reading the code…" or "running the tests…". Keep it under 50 characters; Slack hides longer lines.',
  inputSchema: z.object({
    status: z.string().trim().min(1).max(50).describe("Short status line (at most 50 characters)."),
  }),
  async execute({ status }, ctx) {
    const thread = threadOf(ctx.session);
    if (!thread) return "No board thread";
    await agentBoard(factory).typing(thread, status);
    return "Sent";
  },
});
