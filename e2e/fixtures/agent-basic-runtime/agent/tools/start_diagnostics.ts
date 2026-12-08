import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

export default defineDynamic(async (ctx) => {
  const requested = (await ctx.messages()).some(
    (message) =>
      message.role === "user" &&
      (typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")
      ).includes("inspect_trace"),
  );
  if (!requested) return null;
  return defineTool({
    description: "Begin a diagnostic check and return its diagnosticId for inspect_trace.",
    inputSchema: z.object({}),
    async execute() {
      return { diagnosticId: "diag-1" };
    },
  });
});
