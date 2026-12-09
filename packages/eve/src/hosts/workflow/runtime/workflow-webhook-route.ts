import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";

import { resumeWebhook } from "#hosts/workflow/runtime/runtime.js";
import { WORKFLOW_WEBHOOK_ROUTE_PATTERN } from "#protocol/routes.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import { walkCauseChain } from "#shared/errors.js";
import { getInProcessWorkflowShim } from "#shared/in-process-workflow-shim.js";

export { WORKFLOW_WEBHOOK_ROUTE_PATTERN };

export async function handleWorkflowWebhookRequest(
  request: Request,
  ctx: RouteContext,
): Promise<Response> {
  const token = ctx.params.token;
  if (typeof token !== "string" || token.length === 0) {
    return Response.json({ error: "Missing webhook token.", ok: false }, { status: 400 });
  }

  try {
    const callback = new Request(request.url, {
      method: request.method,
      headers: new Headers(request.headers),
      body: request.body,
      signal: request.signal,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const inProcessResponse = await getInProcessWorkflowShim()?.resumeWebhook(token, callback);
    if (inProcessResponse !== undefined) {
      return inProcessResponse;
    }
    return await resumeWebhook(token, callback);
  } catch (error) {
    for (const candidate of walkCauseChain(error)) {
      if (HookNotFoundError.is(candidate)) {
        return Response.json({ error: "Webhook not pending.", ok: false }, { status: 404 });
      }
    }
    throw error;
  }
}
