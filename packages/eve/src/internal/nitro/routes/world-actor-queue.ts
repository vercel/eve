import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveHostedWorldActorRuntimeForSource } from "#internal/nitro/routes/runtime-stack.js";
import { eveGlobal } from "#shared/eve-global.js";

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

function canResolveDefaultRuntime(config: NitroArtifactsConfig): boolean {
  return config.kind === "development" || readBundledCompiledArtifacts() !== null;
}

export async function handleWorldActorQueueRequest(
  config: NitroArtifactsConfig,
  request: Request,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405 });
  }
  const dispatcher = dispatcherSlot().current;
  if (dispatcher !== undefined) {
    return await dispatcher.handleRequest(config, request);
  }
  if (!canResolveDefaultRuntime(config)) {
    return Response.json(
      { error: "WorldActor queue dispatcher is not registered." },
      { headers: { "Retry-After": "5" }, status: 503 },
    );
  }
  const runtime = resolveHostedWorldActorRuntimeForSource(
    resolveNitroCompiledArtifactsSource(config),
  );
  return await runtime.handleQueueRequest(request);
}

export async function registerWorldActorQueueRoute(config: NitroArtifactsConfig): Promise<boolean> {
  const dispatcher = dispatcherSlot().current;
  if (dispatcher !== undefined) {
    return await dispatcher.registerRoute(config);
  }
  if (!canResolveDefaultRuntime(config)) {
    return false;
  }
  const runtime = resolveHostedWorldActorRuntimeForSource(
    resolveNitroCompiledArtifactsSource(config),
  );
  return await runtime.registerQueueHandler();
}
