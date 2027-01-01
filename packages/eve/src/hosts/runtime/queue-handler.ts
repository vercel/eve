import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

/**
 * Creates a Web-standard `POST` handler that processes durable queue wake webhooks.
 *
 * To coexist cleanly with `withWorkflow()` (which claims `/.well-known/workflow/v1/flow`),
 * mount this handler at a dedicated route such as `app/api/agent/queue/route.ts`, pass
 * `vercel({ queueRoute: "/api/agent/queue" })`, and subscribe `__eve_wkf_workflow_*` in
 * `vercel.json` to that route.
 */
export function createQueueHandler(runtime: EveRuntime): (request: Request) => Promise<Response> {
  const backend = getRuntimeBackend(runtime);
  return async (request: Request): Promise<Response> => {
    if (backend.handleQueueRequest === undefined) {
      return Response.json(
        { error: "This runtime strategy does not accept HTTP queue deliveries.", ok: false },
        { status: 404 },
      );
    }
    return await backend.handleQueueRequest(request);
  };
}
