import { defineWorkflowTool } from "eve/tools";
import { createWebhook } from "eve/workflow";
import { z } from "zod";

import { postWorkflowCallbackStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description: "Verify a durable workflow webhook callback and response.",
  async execute({ service }) {
    "use workflow";

    using callback = createWebhook({
      respondWith: new Response("callback accepted", { status: 202 }),
    });
    await callback.getConflict();
    await postWorkflowCallbackStep(callback.url, service);
    const request = await callback;
    return { callback: await request.json() };
  },
  inputSchema: z.strictObject({ service: z.string() }),
});
