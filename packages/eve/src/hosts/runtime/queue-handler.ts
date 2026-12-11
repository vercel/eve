import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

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
