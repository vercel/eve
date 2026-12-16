import { Client } from "eve/client";
import type { RequestStatus } from "eve/events";
import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Create a child session via Client and return its structured result.",
  async execute(_input, ctx) {
    const deploymentHost = process.env.VERCEL_URL;
    const host = deploymentHost
      ? `https://${deploymentHost}`
      : (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000");
    const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(120_000)]);
    const client = new Client({
      baseUrl: host,
      headers: (): Record<string, string> => {
        const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
        return deploymentHost && bypass ? { "x-vercel-protection-bypass": bypass } : {};
      },
      redirect: "error",
    });
    const { delivery } = await client.sessions.create({
      message: 'Call eve__reply exactly once with {"answer":"client-recursion-ok"}.',
      outputSchema: {
        additionalProperties: false,
        properties: { answer: { const: "client-recursion-ok", type: "string" } },
        required: ["answer"],
        type: "object",
      },
      signal,
    });
    const result = await delivery.result();
    signal.throwIfAborted();
    const status: RequestStatus = result.status;
    return { data: result.data, sessionId: result.sessionId, status };
  },
  inputSchema: z.object({}),
});
