import type { RouteContext } from "#definitions/authoring/channel.js";

export const workflowCallbacks = {
  async handleSessionCallbackRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleSessionCallbackRequest } = await import("#hosts/workflow/subagent-callback.js");
    return await handleSessionCallbackRequest(request, ctx);
  },
  async handleWorkflowWebhookRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleWorkflowWebhookRequest } = await import("#hosts/workflow/webhook-route.js");
    return await handleWorkflowWebhookRequest(request, ctx);
  },
  async resumeRunnableHook(token: string, payload: unknown): Promise<void> {
    const { resumeRunnableHook } = await import("#hosts/workflow/session-inbox/owner.js");
    await resumeRunnableHook(token, payload);
  },
};
