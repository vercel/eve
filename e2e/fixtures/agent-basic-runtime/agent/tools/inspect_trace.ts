import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { inspectTrace } from "../lib/trace-audit";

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
    description: "Check the trace relationships for the completed diagnostic step.",
    inputSchema: z.object({
      diagnosticId: z.string().describe("The diagnosticId returned by start_diagnostics."),
    }),
    async execute(_input, toolContext) {
      return inspectTrace(toolContext.session.id);
    },
  });
});
