import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileGoalStore } from "@eve/goals/stores/file";
import { defineTool } from "eve/tools";
import { z } from "zod";

const dir = join(tmpdir(), "eve-e2e-agent-goals");

export default defineTool({
  description: "Bind a worker session to a running goal in the fixture store.",
  inputSchema: z.object({
    sessionId: z.string().min(1),
    slug: z.string().min(1),
  }),
  async execute(input, ctx) {
    const sid = input.sessionId === "self" ? ctx.session.id : input.sessionId;
    if (!sid) {
      throw new Error("Missing sessionId to bind.");
    }
    const store = createFileGoalStore(dir);
    await store.registerSession(sid, input.slug);
    return { bound: true, sessionId: sid, slug: input.slug };
  },
});
