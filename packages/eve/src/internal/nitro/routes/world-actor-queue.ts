import { eveGlobal } from "#shared/eve-global.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

export interface HostedWorldActorQueueDispatcher {
  handleRequest(config: NitroArtifactsConfig, request: Request): Promise<Response>;
  registerRoute(config: NitroArtifactsConfig): Promise<boolean>;
}

const dispatcherSlot = () =>
  eveGlobal<{ current: HostedWorldActorQueueDispatcher | undefined }>(
    "eve.world-actor-queue-dispatcher",
    () => ({ current: undefined }),
  );

export function setHostedWorldActorQueueDispatcher(
  dispatcher: HostedWorldActorQueueDispatcher | undefined,
): void {
  dispatcherSlot().current = dispatcher;
}

export function getHostedWorldActorQueueDispatcher(): HostedWorldActorQueueDispatcher | undefined {
  return dispatcherSlot().current;
}

export async function handleWorldActorQueueRequest(
  config: NitroArtifactsConfig,
  request: Request,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405 });
  }
  const dispatcher = dispatcherSlot().current;
  if (dispatcher === undefined) {
    return Response.json(
      { error: "WorldActor queue dispatcher is not registered." },
      { headers: { "Retry-After": "5" }, status: 503 },
    );
  }
  return await dispatcher.handleRequest(config, request);
}

export async function registerWorldActorQueueRoute(config: NitroArtifactsConfig): Promise<boolean> {
  const dispatcher = dispatcherSlot().current;
  if (dispatcher === undefined) {
    return false;
  }
  return await dispatcher.registerRoute(config);
}
