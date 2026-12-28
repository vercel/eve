import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileGoalStore } from "@eve/goals/stores/file";
import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Bind an Eve runtime session ID as a worker for a goal slug.",
  inputSchema: z.object({
    slug: z.string().min(1),
    sessionId: z.string().min(1),
  }),
  async execute(input) {
    const store = createFileGoalStore(join(tmpdir(), "eve-e2e-agent-goals"));
    await store.registerSession(input.sessionId, input.slug);
    return { bound: true, sessionId: input.sessionId, slug: input.slug };
  },
});
