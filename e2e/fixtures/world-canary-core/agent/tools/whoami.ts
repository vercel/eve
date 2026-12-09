import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Report current caller and forwarder principals.",
  execute: async (_input, ctx) => ({
    forwardedBy: ctx.session.auth.current?.attributes["eve:forwarded-by"] ?? null,
    principalId: ctx.session.auth.current?.principalId ?? null,
  }),
  inputSchema: z.object({}),
});
