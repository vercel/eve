import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveHostedWorldActorRuntimeForSource } from "#internal/nitro/routes/runtime-stack.js";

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
  if (!canResolveDefaultRuntime(config)) {
    return false;
  }
  const runtime = resolveHostedWorldActorRuntimeForSource(
    resolveNitroCompiledArtifactsSource(config),
  );
  return await runtime.registerQueueHandler();
}
